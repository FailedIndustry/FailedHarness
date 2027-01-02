#!/usr/bin/env node
// Opens the real Android app in an emulator again and again, over recorded phone links, and measures
// how long each opening takes: emulator -> shaped link -> Caddy with TLS, as the phone gateway is ->
// shaped link -> the real server. See docs/internals/16_performance-regressions.md.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { run } from "../../scenarios/shell.ts";
import { cell, median, round } from "../core/report.ts";
import { MetricsError } from "../core/run.ts";
import {
  followTrace,
  IN_NAMESPACE,
  type LinkProfile,
  netem,
  ownCheckout,
  prepareLoopback,
  readServerTimeline,
  readTrace,
  runInNamespace,
  startServer,
  tc,
} from "./link-metrics.ts";
import { type LinkTrace, playableSteps, type TimelineConnection } from "./trace.ts";

const PACKAGE = "com.t3tools.t3code.preview";
// The emulator's own network forwards to it, so it has to look like any address on the internet.
const GATEWAY = "198.51.100.10";
const GATEWAY_PORT = 443;
/** Between the gateway and the server at home, one way. */
const HOME_LINK: LinkProfile = { delayMs: 18, kbit: 100_000, lossPercent: 0 };
const GOOD_LINK: LinkProfile = { delayMs: 10, kbit: 50_000, lossPercent: 0 };
const FINISHED_THREADS = 12;
const LEAD_MS = 1_000;

type Mode = "cold" | "warm";
type Side = "A" | "B";
interface Visit {
  readonly side: Side;
  readonly mode: Mode;
  readonly link: string;
  readonly startedAt: number;
  readonly endedAt: number;
}
interface Packet {
  readonly at: number;
  readonly up: boolean;
  readonly opens: boolean;
  readonly bytes: number;
}

const shapeBothLegs = Effect.fn("androidApp.shapeBothLegs")(function* (serverPort: number) {
  yield* tc(
    "qdisc replace dev lo root handle 1: prio bands 5 priomap 4 4 4 4 4 4 4 4 4 4 4 4 4 4 4 4",
  );
  const legs = [
    { band: 1, match: `sport ${GATEWAY_PORT}`, link: GOOD_LINK },
    { band: 2, match: `dport ${GATEWAY_PORT}`, link: GOOD_LINK },
    { band: 3, match: `sport ${serverPort}`, link: HOME_LINK },
    { band: 4, match: `dport ${serverPort}`, link: HOME_LINK },
  ];
  for (const { band, match, link } of legs) {
    yield* tc(`qdisc replace dev lo parent 1:${band} handle ${band}0: ${netem(link)}`);
    yield* tc(
      `filter replace dev lo parent 1: protocol ip prio ${band} u32 match ip ${match} 0xffff flowid 1:${band}`,
    );
  }
  return {
    set: (next: LinkProfile) =>
      Effect.forEach(
        [1, 2],
        (band) => tc(`qdisc change dev lo parent 1:${band} handle ${band}0: ${netem(next)}`),
        { discard: true },
      ),
  };
});

/** A certificate for the gateway from an authority made for this run, as `[directory, hash]`. */
const makeCertificates = Effect.fn("androidApp.makeCertificates")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const openssl = (args: string) => run("openssl", args.split(" "), { cwd: dir });
  yield* openssl(
    "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=bench-ca -keyout ca.key -out ca.pem",
  );
  yield* openssl(
    "req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=bench -keyout gateway.key -out gateway.csr",
  );
  yield* fs.writeFileString(
    `${dir}/gateway.ext`,
    `subjectAltName=IP:${GATEWAY}\nextendedKeyUsage=serverAuth\n`,
  );
  yield* openssl(
    "x509 -req -in gateway.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile gateway.ext -out gateway.pem",
  );
  const { stdout } = yield* openssl("x509 -in ca.pem -noout -subject_hash_old");
  return stdout.trim();
});

/** As the phone gateway: it ends TLS, answers the route check itself and forwards the rest. */
const caddyfile = (dir: string, serverPort: number) => `{
  admin off
  auto_https off
  default_sni ${GATEWAY}
  servers {
    protocols h1 h2
  }
}
https://${GATEWAY}:${GATEWAY_PORT} {
  log {
    output file ${dir}/requests.log
  }
  tls ${dir}/gateway.pem ${dir}/gateway.key
  @held {
    method GET
    path /.well-known/t3/environment
  }
  handle @held {
    root * ${dir}
    rewrite * /environment.json
    header Content-Type application/json
    header Cache-Control no-store
    encode gzip
    file_server
  }
  handle {
    reverse_proxy 127.0.0.1:${serverPort}
  }
}
`;

const background = Effect.fn("androidApp.background")(function* (
  program: string,
  args: ReadonlyArray<string>,
  logFile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(program, [...args], {
      extendEnv: true,
      env: { XDG_DATA_HOME: `${logFile}.data`, XDG_CONFIG_HOME: `${logFile}.config` },
      forceKillAfter: Duration.seconds(10),
      stdin: "ignore",
    }),
  );
  yield* child.all.pipe(Stream.run(fs.sink(logFile)), Effect.ignore, Effect.forkScoped);
  return child;
});

const startPhone = Effect.fn("androidApp.startPhone")(function* (
  sdk: string,
  avd: string,
  work: string,
  certificateHash: string,
) {
  const adb = (...args: ReadonlyArray<string>) =>
    run(`${sdk}/platform-tools/adb`, args).pipe(
      Effect.map(({ stdout }) => stdout.replaceAll("\r", "").trim()),
    );
  const shell = (command: string) => adb("shell", command);
  yield* Effect.addFinalizer(() =>
    Effect.ignore(adb("emu", "kill").pipe(Effect.andThen(adb("kill-server")))),
  );
  yield* background(
    `${sdk}/emulator/emulator`,
    [
      "-avd",
      avd,
      "-read-only",
      "-no-snapshot",
      "-no-window",
      "-no-audio",
      "-no-boot-anim",
      "-gpu",
      "swiftshader_indirect",
      "-memory",
      "3072",
    ],
    `${work}/emulator.log`,
  );
  yield* shell("getprop sys.boot_completed").pipe(
    Effect.filterOrFail((booted) => booted === "1"),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 120 }),
    Effect.mapError((cause) => new MetricsError({ message: "the emulator never started", cause })),
  );
  yield* adb("root");
  yield* adb("wait-for-device");
  // The app trusts authorities the user installed.
  const installed = `/data/misc/user/0/cacerts-added`;
  yield* shell(`mkdir -p ${installed}`);
  yield* adb("push", `${work}/ca.pem`, `${installed}/${certificateHash}.0`);
  yield* shell(
    `chown -R system:system ${installed} && chmod 755 ${installed} && chmod 644 ${installed}/* && restorecon -R ${installed}`,
  );
  // Android looks for the internet and would call this network useless.
  yield* shell("settings put global captive_portal_mode 0; svc wifi disable; svc wifi enable");
  // The image is discarded afterwards, so what an earlier app left there stays as it was.
  yield* adb("uninstall", PACKAGE).pipe(Effect.ignore);
  yield* shell("settings put system screen_off_timeout 1800000; wm dismiss-keyguard");
  return { adb, shell };
});

const readPackets = (text: string): ReadonlyArray<Packet> =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [at, direction, opens, bytes] = line.split(" ");
      return {
        at: Number(at),
        up: direction === "up",
        opens: opens === "1",
        bytes: Number(bytes),
      };
    });

/**
 * Times of one opening, all as the server's side saw them. Each is late by the same way up as the
 * first packet, so from there on they say what the phone waited.
 */
const timesOf = (
  visit: Visit,
  packets: ReadonlyArray<Packet>,
  connections: ReadonlyArray<TimelineConnection>,
) => {
  const inVisit = packets.filter(({ at }) => at >= visit.startedAt && at < visit.endedAt);
  const firstPacket = inVisit.find(({ up }) => up)?.at;
  const opened = connections.filter(
    ({ openedAt }) => openedAt >= visit.startedAt && openedAt < visit.endedAt,
  );
  const acknowledged = connections
    .flatMap(({ openedAt, frames }) =>
      frames.flatMap(({ atMs, answeredAfterMs }) =>
        answeredAfterMs === null || openedAt + atMs < visit.startedAt
          ? []
          : [{ sentAt: openedAt + atMs, at: openedAt + atMs + answeredAfterMs }],
      ),
    )
    .filter(({ at }) => at < visit.endedAt)
    .toSorted((left, right) => left.at - right.at);
  // The server describes itself first; what follows is threads.
  const content = acknowledged.find(({ sentAt }) => sentAt > acknowledged[0]!.sentAt);
  const since = (at: number | undefined) =>
    at === undefined || firstPacket === undefined ? null : round(at - firstPacket, 0);
  return {
    ...visit,
    appStartMs: firstPacket === undefined ? null : round(firstPacket - visit.startedAt, 0),
    connectedMs: since(opened[0]?.openedAt),
    contentMs: since(content?.at),
    // Work the app moved ahead of its first packet only shows here.
    tapToContentMs: content === undefined ? null : round(content.at - visit.startedAt, 0),
    connections: opened.length,
    tcpOpens: inVisit.filter(({ opens }) => opens).length,
    packets: inVisit.length,
    kilobytes: round(inVisit.reduce((sum, { bytes }) => sum + bytes, 0) / 1_000, 1),
  };
};
type Opening = ReturnType<typeof timesOf>;

const flags = {
  trace: Flag.String("trace").pipe(
    Flag.withDescription("A recorded link (see `report:link convert`); repeat for several."),
    Flag.atLeast(1),
  ),
  openAt: Flag.Finite("open-at").pipe(
    Flag.withDescription("Seconds into each trace at which the app is opened; repeat for several."),
    Flag.atLeast(0),
  ),
  assumeKbit: Flag.Int("assume-kbit").pipe(
    Flag.withDescription("Rate where the recording only has a lower bound."),
    Flag.optional,
  ),
  watch: Flag.Int("watch").pipe(
    Flag.withDescription("Seconds the app stays open each time."),
    Flag.withDefault(6),
  ),
  rounds: Flag.Int("rounds").pipe(Flag.withDefault(1)),
  modes: Flag.Literals("modes", ["both", "cold", "warm"]).pipe(
    Flag.withDescription("Cold starts the app anew, warm brings it back from the background."),
    Flag.withDefault("both" as const),
  ),
  sdk: Flag.String("sdk").pipe(
    Flag.withDescription("Android SDK with an emulator; its image must allow `adb root`."),
  ),
  avd: Flag.String("avd"),
  caddy: Flag.String("caddy").pipe(Flag.withDefault("caddy")),
  out: Flag.String("out").pipe(
    Flag.withDescription("Directory for every opening and a screenshot."),
  ),
};

const measure = Effect.fn("androidApp.measure")(function* (input: {
  readonly apks: Readonly<Record<Side, string>>;
  readonly traces: ReadonlyArray<{ readonly name: string; readonly trace: LinkTrace }>;
  readonly openAt: ReadonlyArray<number>;
  readonly assumeKbit: number | undefined;
  readonly rounds: number;
  readonly watch: number;
  readonly modes: ReadonlyArray<Mode>;
  readonly sdk: string;
  readonly avd: string;
  readonly caddy: string;
  readonly out: string;
  readonly checkout: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  const work = yield* fs.makeTempDirectoryScoped({ prefix: "link-android-" });
  yield* fs.makeDirectory(input.out, { recursive: true });
  yield* prepareLoopback;
  yield* run("ip", ["addr", "add", `${GATEWAY}/32`, "dev", "lo"]);
  const certificateHash = yield* makeCertificates(work);

  yield* Console.error("starting the server and the emulator...");
  const [server, phone] = yield* Effect.all(
    [startServer(input.checkout), startPhone(input.sdk, input.avd, work, certificateHash)],
    { concurrency: 2 },
  );
  const { adb, shell } = phone;
  const descriptor = yield* http
    .get(`${server.origin}/.well-known/t3/environment`)
    .pipe(Effect.flatMap((response) => response.text));
  yield* fs.writeFileString(`${work}/environment.json`, descriptor);
  yield* fs.writeFileString(`${work}/Caddyfile`, caddyfile(work, server.port));
  yield* background(
    input.caddy,
    ["run", "--config", `${work}/Caddyfile`, "--adapter", "caddyfile"],
    `${work}/caddy.log`,
  );
  yield* background(
    "python3",
    [`${import.meta.dirname}/packet-tap.py`, `${GATEWAY_PORT}`],
    `${work}/packets`,
  );
  yield* Effect.forEach(
    Array.from({ length: FINISHED_THREADS }),
    () => server.startStreaming("multi-turn"),
    { concurrency: 4 },
  );
  const watched = yield* server.startStreaming("bench-stream");
  const link = yield* shapeBothLegs(server.port);

  const open = (uri?: string) =>
    shell(
      uri === undefined
        ? `am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${PACKAGE}/.MainActivity`
        : `am start -a android.intent.action.VIEW -d '${uri}' ${PACKAGE}`,
    );
  const screenshot = (name: string) =>
    shell("screencap -p /data/local/tmp/screen.png").pipe(
      Effect.andThen(adb("pull", "/data/local/tmp/screen.png", `${input.out}/${name}.png`)),
    );

  yield* adb("install", "-r", input.apks.A);
  yield* shell(`pm grant ${PACKAGE} android.permission.POST_NOTIFICATIONS`).pipe(Effect.ignore);
  const pairing = yield* server.cli("auth", "pairing", "create", "--json");
  const { credential } = yield* decodePairing(pairing);
  yield* open("t3code-preview://settings/environment-new");
  // A release build takes no pairing link, so this fills in the form like a person.
  const fields = yield* shell(
    "uiautomator dump /data/local/tmp/form.xml >/dev/null; cat /data/local/tmp/form.xml",
  ).pipe(
    Effect.map((xml) =>
      [
        ...xml.matchAll(
          /class="android.widget.EditText"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g,
        ),
      ].map(
        ([, left, top, right, bottom]) =>
          `${(Number(left) + Number(right)) / 2} ${(Number(top) + Number(bottom)) / 2}`,
      ),
    ),
    Effect.filterOrFail((found) => found.length === 2),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }),
    Effect.tapError(() => Effect.ignore(screenshot("no-pairing-form"))),
    Effect.mapError(
      (cause) => new MetricsError({ message: "the pairing form never opened", cause }),
    ),
  );
  yield* shell(
    [
      `input tap ${fields[0]}`,
      `input text https://${GATEWAY}`,
      `input tap ${fields[1]}`,
      `input text ${credential}`,
      "input keyevent KEYCODE_ENTER",
    ].join("; sleep 1; "),
  );
  yield* Effect.sleep("8 seconds");
  yield* screenshot("paired");

  const visits: Array<Visit> = [];
  const openOnce = Effect.fn("androidApp.openOnce")(function* (
    side: Side,
    mode: Mode,
    { name, trace }: (typeof input.traces)[number],
    atSeconds: number,
  ) {
    const playable = playableSteps(trace, input.assumeKbit);
    if (!playable) return yield* new MetricsError({ message: `${name}: pass --assume-kbit` });
    yield* mode === "cold"
      ? shell(`am force-stop ${PACKAGE}`)
      : shell(
          // What Android does by itself some time after the app left the screen: no code of it runs,
          // and its connections are gone.
          `input keyevent KEYCODE_HOME; sleep 2; am freeze $(pidof ${PACKAGE}) || am freeze ${PACKAGE}`,
        );
    yield* link.set(GOOD_LINK);
    yield* Effect.sleep("2 seconds");
    const startAt = (yield* Clock.currentTimeMillis) + LEAD_MS - atSeconds * 1_000;
    const follower = yield* followTrace(link, playable.steps, trace.outages, startAt).pipe(
      Effect.forkScoped,
    );
    yield* Effect.sleep(LEAD_MS);
    const startedAt = yield* Clock.currentTimeMillis;
    yield* open();
    yield* Effect.sleep(Duration.seconds(input.watch));
    yield* Fiber.interrupt(follower);
    visits.push({
      side,
      mode,
      link: `${name}@${atSeconds}`,
      startedAt,
      endedAt: yield* Clock.currentTimeMillis,
    });
  }, Effect.scoped);

  for (let index = 0; index < input.rounds; index += 1) {
    // Whoever goes second finds a warmer machine, so they take turns.
    for (const side of index % 2 === 0 ? (["A", "B"] as const) : (["B", "A"] as const)) {
      yield* Console.error(`round ${index + 1}/${input.rounds}: ${side}`);
      yield* link.set(GOOD_LINK);
      yield* adb("install", "-r", input.apks[side]);
      yield* shell(`cmd package compile -m speed -f ${PACKAGE}`);
      for (const mode of input.modes) {
        yield* link.set(GOOD_LINK);
        yield* open(
          mode === "warm"
            ? `t3code-preview://threads/${server.environmentId}/${watched}`
            : undefined,
        );
        yield* Effect.sleep("8 seconds");
        yield* screenshot(`${index + 1}-${side}-${mode}`);
        for (const traced of input.traces) {
          for (const at of input.openAt) yield* openOnce(side, mode, traced, at);
        }
      }
    }
  }
  yield* fs.writeFileString(`${input.out}/app.log`, yield* adb("logcat", "-d", "-v", "epoch"));
  yield* server.stop;
  const packets = readPackets(yield* fs.readFileString(`${work}/packets`));
  const timeline = yield* readServerTimeline(server.logs);
  const openings = visits.map((visit) => timesOf(visit, packets, timeline));
  yield* fs.writeFileString(
    `${input.out}/openings.json`,
    `${encodeJson({ openings, timeline, packets })}\n`,
  );
  yield* fs.copy(`${work}/requests.log`, `${input.out}/requests.log`);
  return report(openings);
});
const decodePairing = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const METRICS = [
  "tapToContentMs",
  "appStartMs",
  "connectedMs",
  "contentMs",
  "connections",
  "tcpOpens",
  "packets",
  "kilobytes",
] as const satisfies ReadonlyArray<keyof Opening>;

function report(openings: ReadonlyArray<Opening>) {
  const lines = ["| median (lowest to highest) | A | B |", "| :-- | --: | --: |"];
  for (const mode of ["cold", "warm"] as const) {
    for (const metric of METRICS) {
      const columns = (["A", "B"] as const).map((side) => {
        const values = openings
          .filter((opening) => opening.side === side && opening.mode === mode)
          .map((opening) => opening[metric]);
        const known = values.filter((value) => value !== null);
        if (values.length === 0) return "–";
        const missing = values.length - known.length;
        if (known.length === 0) return "never";
        return `${cell(median(known))} (${cell(Math.min(...known))} to ${cell(Math.max(...known))})${missing > 0 ? `, ${missing} of ${values.length} never` : ""}`;
      });
      if (columns.some((column) => column !== "–")) {
        lines.push(`| ${mode} ${metric} | ${columns.join(" | ")} |`);
      }
    }
  }
  return lines.join("\n");
}

const command = Command.make(
  "android-app",
  {
    apkA: Argument.String("apk-a").pipe(Argument.withDescription("x86_64 preview app, baseline.")),
    apkB: Argument.String("apk-b").pipe(Argument.withDescription("The same for the candidate.")),
    ...flags,
    checkout: Flag.String("checkout").pipe(
      Flag.withDescription("Checkout whose server runs; by default this one."),
      Flag.optional,
    ),
  },
  Effect.fn("androidApp.run")(function* (input) {
    const path = yield* Path.Path;
    const checkout = Option.isSome(input.checkout)
      ? path.resolve(input.checkout.value)
      : yield* ownCheckout;
    const openAt = input.openAt.length > 0 ? input.openAt : [5];
    if (yield* Config.Boolean(IN_NAMESPACE).pipe(Config.withDefault(false))) {
      const traces = yield* Effect.forEach(input.trace, (file) =>
        readTrace(file).pipe(
          Effect.map((trace) => ({ name: path.basename(file, ".json"), trace })),
        ),
      );
      yield* Console.log(
        yield* measure({
          ...input,
          checkout,
          traces,
          openAt,
          apks: { A: input.apkA, B: input.apkB },
          assumeKbit: Option.getOrUndefined(input.assumeKbit),
          modes: input.modes === "both" ? ["cold", "warm"] : [input.modes],
        }),
      );
      return;
    }
    yield* Console.log(
      yield* runInNamespace(
        checkout,
        [
          ...input.trace.flatMap((file) => ["--trace", path.resolve(file)]),
          ...openAt.flatMap((at) => ["--open-at", `${at}`]),
          ...Option.match(input.assumeKbit, {
            onNone: () => [],
            onSome: (kbit) => ["--assume-kbit", `${kbit}`],
          }),
          "--rounds",
          `${input.rounds}`,
          "--watch",
          `${input.watch}`,
          "--modes",
          input.modes,
          "--sdk",
          path.resolve(input.sdk),
          "--avd",
          input.avd,
          "--caddy",
          input.caddy,
          "--out",
          path.resolve(input.out),
          path.resolve(input.apkA),
          path.resolve(input.apkB),
        ],
        "android-app.ts",
      ),
    );
  }, Effect.scoped),
).pipe(
  Command.withDescription(
    "Open two builds of the Android app in an emulator over recorded phone links, cold and from the background, and compare how long each takes to connect and to show something new.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "1" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}

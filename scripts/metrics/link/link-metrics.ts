#!/usr/bin/env node
// Measures what one connected client costs, and how fresh it stays, on a slow and lossy link: the
// real server and the real RPC session, with Linux netem between them and every IP packet counted.
// See docs/internals/16_performance-regressions.md.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  BearerConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import * as RpcSession from "@t3tools/client-runtime/rpc-session";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadStreamItem,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Socket from "effect/socket/Socket";

import { prepareHome, SCENARIO_MACHINE_ENV } from "../../scenarios/start-app.ts";
import { run } from "../../scenarios/shell.ts";
import { cell, compareSeries, round } from "../core/report.ts";
import { descendantsOf, freePort, MetricsError, nowMs, output } from "../core/run.ts";
import { readCapture } from "./pcap.ts";
import {
  compareToRecording,
  cutWorkload,
  describeUnknowns,
  LinkTrace,
  observeFrames,
  playableSteps,
  readTimeline,
  Recorded,
  summarize,
  traceLink,
  visitsOf,
  updateAges,
  type Workload,
} from "./trace.ts";
import { AMBIENT_MODEL, type AgentPlan, LIVE_MODEL, noise } from "./workload-agent.ts";

/** One-way delay, so a round trip costs twice this. Rates are per direction. */
export interface LinkProfile {
  readonly delayMs: number;
  readonly kbit: number;
  readonly lossPercent: number;
}
const PROFILES = {
  "slow-3g": { delayMs: 200, kbit: 400, lossPercent: 1 },
  edge: { delayMs: 300, kbit: 60, lossPercent: 2 },
  lte: { delayMs: 25, kbit: 20_000, lossPercent: 0 },
  lan: { delayMs: 0.5, kbit: 1_000_000, lossPercent: 0 },
} satisfies Record<string, LinkProfile>;
type ProfileName = keyof typeof PROFILES;
type Compression = "on" | "off";
type Format = "json" | "compact";
type Surface = "web" | "mobile";

export const IN_NAMESPACE = "T3_LINK_METRICS_NAMESPACE";
/** A directory for the server's logs, whose timeline records this simulated link like a real one. */
const KEEP_LOGS = "T3_LINK_METRICS_KEEP_LOGS";
const REPLAY_AGENT = new URL("../../../apps/server/scripts/dev-replay-agent.ts", import.meta.url);
const WORKLOAD_AGENT = new URL("./workload-agent.ts", import.meta.url);
// The loopback device counts an Ethernet header that no real access link charges this way.
const LOOPBACK_HEADER_BYTES = 14;
// As the connection supervisor of the clients gives up.
const CONNECT_TIMEOUT = Duration.seconds(15);
const ACTIVITY_REPORT_EVERY = Duration.seconds(25);

const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const decodeJson = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
const decodeJsonObject = Schema.decodeUnknownEffect(JsonObject);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const QdiscStats = Schema.Array(
  Schema.Struct({
    kind: Schema.String,
    handle: Schema.String,
    bytes: Schema.Number,
    packets: Schema.Number,
    drops: Schema.Number,
  }),
);

interface Traffic {
  readonly packets: number;
  readonly bytes: number;
}
interface LinkTraffic {
  readonly down: Traffic;
  readonly up: Traffic;
}

export const tc = (args: string) =>
  run("tc", args.split(" ")).pipe(
    Effect.mapError((cause) => new MetricsError({ message: `tc ${args}`, cause })),
  );

export const netem = ({ delayMs, kbit, lossPercent }: LinkProfile) =>
  `netem delay ${delayMs}ms rate ${Math.max(1, Math.round(kbit))}kbit loss ${lossPercent}% limit 1000`;

/** Shapes only the server's port, each direction on its own queue, at a real link's packet size. */
const shapeLink = Effect.fn("linkMetrics.shapeLink")(function* (port: number, link: LinkProfile) {
  yield* tc(
    "qdisc replace dev lo root handle 1: prio bands 3 priomap 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2",
  );
  yield* tc(`qdisc replace dev lo parent 1:1 handle 10: ${netem(link)}`);
  yield* tc(`qdisc replace dev lo parent 1:2 handle 20: ${netem(link)}`);
  yield* tc(
    `filter replace dev lo parent 1: protocol ip prio 1 u32 match ip sport ${port} 0xffff flowid 1:1`,
  );
  yield* tc(
    `filter replace dev lo parent 1: protocol ip prio 2 u32 match ip dport ${port} 0xffff flowid 1:2`,
  );
  const set = (next: LinkProfile) =>
    Effect.all(
      [
        tc(`qdisc change dev lo parent 1:1 handle 10: ${netem(next)}`),
        tc(`qdisc change dev lo parent 1:2 handle 20: ${netem(next)}`),
      ],
      { discard: true },
    );
  return {
    set,
    blackout: (duration: Duration.Input) =>
      set({ ...link, lossPercent: 100 }).pipe(
        Effect.andThen(Effect.sleep(duration)),
        Effect.andThen(set(link)),
      ),
  };
});

/** Packets the sender put on the link, the ones the link then lost included. */
const readTraffic = Effect.gen(function* () {
  const { stdout } = yield* run("tc", ["-s", "-j", "qdisc", "show", "dev", "lo"]);
  const stats = yield* decodeJson(QdiscStats)(stdout);
  const queue = (handle: string): Traffic => {
    const found = stats.find((entry) => entry.handle === handle);
    const packets = found?.packets ?? 0;
    return {
      packets: packets + (found?.drops ?? 0),
      bytes: (found?.bytes ?? 0) - packets * LOOPBACK_HEADER_BYTES,
    };
  };
  return { down: queue("10:"), up: queue("20:") } satisfies LinkTraffic;
}).pipe(Effect.mapError((cause) => new MetricsError({ message: "reading tc counters", cause })));

const trafficBetween = (before: LinkTraffic, after: LinkTraffic): LinkTraffic => ({
  down: {
    packets: after.down.packets - before.down.packets,
    bytes: after.down.bytes - before.down.bytes,
  },
  up: { packets: after.up.packets - before.up.packets, bytes: after.up.bytes - before.up.bytes },
});

const percentile = (values: ReadonlyArray<number>, share: number) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted.length === 0
    ? null
    : round(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!, 0);
};

/**
 * A server with one finished thread, whose agent replays a turn that streams for many minutes, or
 * the recorded updates in `planFile`.
 */
export const startServer = Effect.fn("linkMetrics.startServer")(function* (
  checkout: string,
  planFile?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const http = yield* HttpClient.HttpClient;
  const node = yield* HostProcess.ExecutablePath;
  const hostEnvironment = yield* HostProcess.Environment;
  const serverDir = path.join(checkout, "apps/server");
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "link-metrics-" });
  const baseDir = path.join(home, "base");
  yield* prepareHome(baseDir);
  const settingsFile = path.join(baseDir, "userdata/settings.json");
  const settings = yield* fs
    .readFileString(settingsFile)
    .pipe(Effect.flatMap(decodeJson(JsonObject)));
  yield* fs.writeFileString(
    settingsFile,
    encodeJson({
      ...settings,
      providerInstances: {
        ...(yield* decodeJsonObject(settings.providerInstances)),
        devReplay: {
          displayName: "Replay (dev)",
          driver: "acpRegistry",
          config: {
            source: "local",
            commandPath: node,
            commandArgs:
              planFile === undefined
                ? [yield* path.fromFileUrl(REPLAY_AGENT)]
                : [yield* path.fromFileUrl(WORKLOAD_AGENT), planFile],
          },
        },
      },
    }),
  );
  const project = path.join(home, "project");
  yield* fs.makeDirectory(project);
  yield* fs.writeFileString(path.join(project, "README.md"), "# bench\n");
  yield* run("git", ["-c", "init.defaultRefFormat=files", "init", "-q", "-b", "main"], {
    cwd: project,
  });
  yield* run("git", ["add", "."], { cwd: project });
  yield* run(
    "git",
    ["-c", "user.email=bench@t3.codes", "-c", "user.name=bench", "commit", "-qm", "init"],
    { cwd: project },
  );
  const dropped = new Set(["T3CODE_HOME", "XDG_CONFIG_HOME", "VITE_HTTP_URL", "VITE_WS_URL"]);
  const env = {
    ...Object.fromEntries(
      Object.entries(hostEnvironment).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && !dropped.has(entry[0]),
      ),
    ),
    HOME: home,
    OTEL_SDK_DISABLED: "true",
    T3CODE_DEV_SEED: "0",
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
    ...SCENARIO_MACHINE_ENV,
  };
  const keepLogs = yield* Config.String(KEEP_LOGS).pipe(Config.option);
  // Runs once the server has stopped, and so has written everything.
  yield* Effect.addFinalizer(() =>
    Option.isSome(keepLogs)
      ? Effect.ignore(fs.copy(path.join(baseDir, "userdata/logs"), keepLogs.value))
      : Effect.void,
  );
  const port = yield* freePort;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      node,
      ["src/bin.ts", "serve", "--base-dir", baseDir, "--port", `${port}`, "--host", "127.0.0.1"],
      {
        cwd: serverDir,
        env,
        extendEnv: false,
        forceKillAfter: Duration.seconds(10),
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      },
    ),
  );
  const stop = yield* Effect.cached(
    Effect.gen(function* () {
      const spawned = yield* descendantsOf(Number(child.pid)).pipe(Effect.orElseSucceed(() => []));
      yield* child
        .kill({ killSignal: "SIGTERM", forceKillAfter: Duration.seconds(10) })
        .pipe(Effect.timeout(Duration.seconds(15)), Effect.ignore);
      if (spawned.length > 0) yield* output("kill", ["-9", ...spawned.map(String)]);
    }).pipe(Effect.ignore),
  );
  yield* Effect.addFinalizer(() => stop);
  const origin = `http://127.0.0.1:${port}`;
  const environmentId = yield* http.get(`${origin}/.well-known/t3/environment`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(
      HttpClientResponse.schemaBodyJson(Schema.Struct({ environmentId: EnvironmentId })),
    ),
    Effect.map((descriptor) => descriptor.environmentId),
    Effect.timeout(Duration.seconds(1)),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(200)), times: 300 }),
    Effect.mapError((cause) => new MetricsError({ message: "the server never answered", cause })),
  );
  yield* fs.exists(path.join(baseDir, "userdata/server-runtime.json")).pipe(
    Effect.filterOrFail((recorded) => recorded),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(100)), times: 3_000 }),
    Effect.mapError(() => new MetricsError({ message: "server never recorded its runtime state" })),
  );
  const cli = (...args: ReadonlyArray<string>) =>
    run(node, ["src/bin.ts", ...args, "--base-dir", baseDir], { cwd: serverDir, env }).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
    );
  yield* cli("project", "add", project);
  const thread = (model: string, ...flags: ReadonlyArray<string>) =>
    cli(
      "thread",
      "start",
      project,
      "Start",
      "--title",
      model,
      "--provider",
      "devReplay",
      "--model",
      model,
      "--json",
      ...flags,
    ).pipe(
      Effect.flatMap(decodeJson(Schema.Struct({ threadId: ThreadId }))),
      Effect.map(({ threadId }) => threadId),
    );
  return {
    port,
    origin,
    environmentId,
    project,
    stop,
    logs: path.join(baseDir, "userdata/logs"),
    cli,
    token: yield* cli("auth", "session", "issue", "--token-only"),
    startStreaming: thread,
  };
});
type Server = Effect.Success<ReturnType<typeof startServer>>;

// `ws` compresses both directions as browsers do; Node's own WebSocket only inflates.
const layerWebSocket = (compression: Compression) =>
  Layer.succeed(
    Socket.WebSocketConstructor,
    (url, protocols) =>
      new NodeWS.WebSocket(url, protocols as string | string[] | undefined, {
        perMessageDeflate: compression === "on",
      }) as unknown as globalThis.WebSocket,
  );

const connect = Effect.fn("linkMetrics.connect")(function* (server: Server, surface: Surface) {
  const http = yield* HttpClient.HttpClient;
  const { ticket } = yield* http
    .execute(
      HttpClientRequest.post(`${server.origin}/api/auth/websocket-ticket`).pipe(
        HttpClientRequest.bearerToken(server.token),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    );
  const factory = yield* RpcSession.RpcSessionFactory;
  const prepared: PreparedConnection = {
    environmentId: server.environmentId,
    label: "bench",
    httpBaseUrl: server.origin,
    socketUrl: `${server.origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&clientSurface=${surface}&clientAppVersion=bench&wsTicket=${encodeURIComponent(ticket)}`,
    httpAuthorization: null,
    target: new BearerConnectionTarget({
      environmentId: server.environmentId,
      label: "bench",
      connectionId: "bench",
    }),
  };
  const session = yield* factory.connect(prepared);
  yield* session.ready;
  return session;
});

interface ThreadWatch {
  /** Milliseconds from the server recording an event to this client decoding it. */
  staleness: Array<number>;
  /** When each of those was decoded. */
  receivedAt: Array<number>;
  sequence: number | undefined;
  items: number;
}

const THREAD_OPTIONS = {
  requestCompletionMarker: true,
  acceptBoundedSnapshot: true,
  acceptDeferredWork: true,
  acceptCompactTurnItems: true,
  acceptCompactIds: true,
  acceptDedupedBodies: true,
  acceptTextAppends: true,
} as const;

/** Holds what an open web app holds: config, the sidebar, branch status, a thread and presence. */
const attach = Effect.fn("linkMetrics.attach")(function* (
  server: Server,
  threadId: ThreadId,
  watch: ThreadWatch,
  surface: Surface,
) {
  const session = yield* connect(server, surface).pipe(Effect.timeout(CONNECT_TIMEOUT));
  const { client } = session;
  const synchronized = yield* Deferred.make<void>();
  const shellSynchronized = yield* Deferred.make<void>();
  yield* client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
    requestCompletionMarker: true,
    omitIdleSubagents: true,
    omitOlderSettled: true,
  }).pipe(
    Stream.runForEach((item) =>
      item.kind === "synchronized" ? Deferred.succeed(shellSynchronized, undefined) : Effect.void,
    ),
    Effect.forkScoped,
  );
  yield* client[WS_METHODS.subscribeVcsStatus]({ cwd: server.project }).pipe(
    Stream.runDrain,
    Effect.forkScoped,
  );
  const onItem = Effect.fnUntraced(function* (item: OrchestrationV2ThreadStreamItem) {
    if (item.kind === "synchronized") yield* Deferred.succeed(synchronized, undefined);
    if (item.kind === "snapshot") watch.sequence = item.snapshotSequence;
    if (item.kind !== "event") return;
    watch.items += 1;
    watch.sequence = item.sequence;
    const now = yield* Clock.currentTimeMillis;
    watch.receivedAt.push(now);
    watch.staleness.push(now - DateTime.toEpochMillis(item.event.occurredAt));
  });
  yield* client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
    ...THREAD_OPTIONS,
    threadId,
    ...(watch.sequence === undefined ? {} : { afterSequence: watch.sequence }),
  }).pipe(Stream.runForEach(onItem), Effect.forkScoped);
  yield* client[WS_METHODS.serverReportClientActivity]({
    clientId: "bench",
    clientKind: surface,
    visible: true,
    focused: true,
    recentlyInteracted: true,
    appState: "active",
    scopes: [{ type: "provider-status" }, { type: "vcs-status", cwd: server.project }],
    ttlMs: 45_000,
    observedAt: yield* DateTime.now,
  }).pipe(Effect.ignore, Effect.repeat(Schedule.spaced(ACTIVITY_REPORT_EVERY)), Effect.forkScoped);
  yield* Deferred.await(synchronized).pipe(
    Effect.andThen(Deferred.await(shellSynchronized)),
    Effect.raceFirst(session.closed),
  );
  return session;
});

const newWatch = (sequence?: number): ThreadWatch => ({
  staleness: [],
  receivedAt: [],
  sequence,
  items: 0,
});

/** Traffic over `seconds`, normalised per minute so windows of different lengths compare. */
const measureWindow = Effect.fn("linkMetrics.window")(function* (seconds: number) {
  const before = yield* readTraffic;
  yield* Effect.sleep(Duration.seconds(seconds));
  const spent = trafficBetween(before, yield* readTraffic);
  const perMinute = (value: number) => round((value * 60) / seconds, 0);
  return {
    downPacketsPerMin: perMinute(spent.down.packets),
    upPacketsPerMin: perMinute(spent.up.packets),
    downBytesPerMin: perMinute(spent.down.bytes),
    upBytesPerMin: perMinute(spent.up.bytes),
  };
});

const timed = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const before = yield* readTraffic;
  const startedAt = yield* nowMs;
  const value = yield* effect;
  const ms = round((yield* nowMs) - startedAt, 0);
  const spent = trafficBetween(before, yield* readTraffic);
  return {
    value,
    cost: {
      ms,
      downPackets: spent.down.packets,
      upPackets: spent.up.packets,
      downBytes: spent.down.bytes,
      upBytes: spent.up.bytes,
    },
  };
});

export const prepareLoopback = Effect.gen(function* () {
  yield* run("ip", ["link", "set", "lo", "mtu", "1500", "up"]);
  // Offloads would merge segments and count one packet where a real link carries many.
  yield* run("ethtool", ["-K", "lo", "tso", "off", "gso", "off", "gro", "off"]);
});

const measure = Effect.fn("linkMetrics.measure")(function* (
  checkout: string,
  profile: ProfileName,
  seconds: number,
  answer: AnswerName,
  surface: Surface,
) {
  yield* prepareLoopback;
  yield* Console.error(`starting the server of ${checkout}...`);
  const server = yield* startServer(checkout);
  const idleThread = yield* server.startStreaming("multi-turn", "--wait");
  const streaming = yield* server.startStreaming(ANSWERS[answer].model);
  const link = yield* shapeLink(server.port, PROFILES[profile]);

  yield* Console.error(`${profile}: idle client`);
  const idle = yield* Effect.scoped(
    Effect.gen(function* () {
      const opened = yield* timed(attach(server, idleThread, newWatch(), surface));
      yield* Effect.sleep("3 seconds");
      return { open: opened.cost, window: yield* measureWindow(seconds) };
    }),
  );

  yield* Console.error(`${profile}: client watching a working thread`);
  const watch = newWatch();
  const working = yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* attach(server, streaming, watch, surface);
      yield* Effect.sleep(ANSWERS[answer].warmup);
      watch.staleness = [];
      watch.items = 0;
      const answers: Array<number> = [];
      yield* Effect.gen(function* () {
        const startedAt = yield* nowMs;
        yield* session.probe;
        answers.push((yield* nowMs) - startedAt);
      }).pipe(Effect.repeat(Schedule.spaced("3 seconds")), Effect.ignore, Effect.forkScoped);
      const window = yield* measureWindow(seconds);
      return {
        ...window,
        updates: watch.items,
        stalenessMsP50: percentile(watch.staleness, 0.5),
        stalenessMsP95: percentile(watch.staleness, 0.95),
        answerMsP50: percentile(answers, 0.5),
        answerMsP95: percentile(answers, 0.95),
      };
    }),
  );

  yield* Console.error(`${profile}: 8 s blackout under a working thread`);
  const blackout = yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* attach(server, streaming, watch, surface);
      yield* Effect.sleep("2 seconds");
      yield* link.blackout("8 seconds");
      watch.staleness = [];
      const recovered = yield* timed(
        Effect.suspend(() =>
          (watch.staleness.at(-1) ?? Infinity) < 2_000 ? Effect.void : Effect.fail("stale"),
        ).pipe(
          Effect.retry(Schedule.spaced("20 millis")),
          Effect.raceFirst(session.closed.pipe(Effect.ignore)),
          Effect.timeoutOption("60 seconds"),
        ),
      );
      return { ...recovered.cost, freshAgain: (watch.staleness.at(-1) ?? Infinity) < 2_000 };
    }),
  );

  yield* Console.error(`${profile}: reconnect with a cursor`);
  yield* Effect.sleep("5 seconds");
  const resume = yield* Effect.scoped(timed(attach(server, streaming, watch, surface)));
  return {
    profile,
    seconds,
    open: idle.open,
    idle: idle.window,
    working,
    blackout,
    resume: resume.cost,
  };
});

const ANSWERS = {
  short: { model: "bench-stream", warmup: "3 seconds" },
  // Past 32 K characters compression no longer reaches the previous copy of the answer.
  long: { model: "bench-answer", warmup: "20 seconds" },
} as const;
type AnswerName = keyof typeof ANSWERS;

/** Until the replay starts: two threads start and the phone attaches. */
const SETUP_TIME = Duration.seconds(20);
const CONNECT_SETTLES_MS = 5_000;
const RECONNECT_AFTER = Duration.seconds(1);
// What one update costs beside its text, measured with `--profile lan`. Random text packs into six
// bits a character.
const FRAME_OVERHEAD_BYTES = { compact: 60, json: 115 } as const;
const BYTES_PER_CHAR = 0.76;

const charsFor = (bytes: number, compact: boolean) =>
  Math.max(
    1,
    Math.round((bytes - FRAME_OVERHEAD_BYTES[compact ? "compact" : "json"]) / BYTES_PER_CHAR),
  );

/** Moves the link through the recorded steps and outages, one change after the other. */
export const followTrace = Effect.fn("linkMetrics.followTrace")(function* (
  link: Pick<Effect.Success<ReturnType<typeof shapeLink>>, "set">,
  steps: LinkTrace["steps"],
  outages: LinkTrace["outages"],
  startAt: number,
) {
  const times = [
    ...new Set([
      ...steps.map(({ atMs }) => atMs),
      ...outages.flatMap(({ startMs, endMs }) => [startMs, endMs]),
    ]),
  ].toSorted((left, right) => left - right);
  let current = "";
  for (const at of times) {
    const step = steps.findLast(({ atMs }) => atMs <= at) ?? steps[0]!;
    const down = outages.some(({ startMs, endMs }) => startMs <= at && at < endMs);
    const next = {
      delayMs: step.delayMs,
      kbit: step.kbit,
      lossPercent: down ? 100 : step.lossPercent,
    };
    const key = `${next.delayMs} ${next.kbit} ${next.lossPercent}`;
    if (key === current) continue;
    current = key;
    yield* Effect.sleep(Math.max(0, startAt + at - (yield* Clock.currentTimeMillis)));
    yield* link.set(next);
  }
});

export const readServerTimeline = Effect.fn("linkMetrics.readServerTimeline")(function* (
  logs: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = (yield* fs.readDirectory(logs)).filter((name) =>
    name.startsWith("client-timeline-"),
  );
  const texts = yield* Effect.forEach(names, (name) => fs.readFileString(path.join(logs, name)));
  return readTimeline(texts.join("\n"));
});

/** Offers a server the recorded updates over the recorded link and watches one phone receive them. */
const replay = Effect.fn("linkMetrics.replay")(function* (
  checkout: string,
  trace: LinkTrace,
  workload: Workload,
  assumedKbit: number | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const playable = playableSteps(trace, assumedKbit);
  if (!playable) {
    return yield* new MetricsError({
      message:
        "the recording never filled the link, so its rate is unknown: pass --assume-kbit to choose one",
    });
  }
  yield* prepareLoopback;
  const planDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-plan-" });
  const planFile = path.join(planDir, "plan.json");
  const server = yield* startServer(checkout, planFile);

  const settled = ({ atMs }: { readonly atMs: number }) =>
    !workload.connections.some(
      ({ openedMs }) => atMs >= openedMs && atMs < openedMs + CONNECT_SETTLES_MS,
    );
  const later = workload.frames.filter(settled);
  const updates = (kind: "live" | "ambient") =>
    workload.frames
      .filter((frame) => frame.kind === kind)
      .map(({ atMs, bytes }) => [atMs, charsFor(bytes, workload.compact)] as const);
  // Reads of files of the same size stand in for what the phone asked for once it was connected.
  const requested = later.filter(({ kind }) => kind === "snapshot" || kind === "reply");
  const snapshots = workload.frames.filter(({ kind }) => kind === "snapshot");
  const historyBytes = Math.max(0, ...snapshots.map(({ bytes }) => bytes));
  yield* Effect.forEach(requested, ({ bytes }, index) =>
    fs.writeFileString(
      path.join(server.project, `requested-${index}.txt`),
      noise(charsFor(bytes, workload.compact), index + 1),
    ),
  );
  const startAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(SETUP_TIME);
  const plan: AgentPlan = {
    startAt,
    historyChars: charsFor(historyBytes, workload.compact),
    live: updates("live"),
    ambient: updates("ambient"),
  };
  yield* fs.writeFileString(planFile, encodeJson(plan));
  const watched = yield* server.startStreaming(LIVE_MODEL);
  yield* server.startStreaming(AMBIENT_MODEL);
  const link = yield* shapeLink(server.port, PROFILES.lan);
  const until = (atMs: number) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.sleep(Math.max(0, startAt + atMs - now)),
    );

  const watch = newWatch();
  let disconnects = 0;
  let session: RpcSession.RpcSession | undefined;
  const stayConnected = Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        session = yield* attach(server, watched, watch, "mobile");
        return yield* session.closed;
      }),
    ).pipe(Effect.catchCause((cause) => Console.error(`disconnected: ${Cause.pretty(cause)}`)));
    session = undefined;
    disconnects += 1;
    yield* Effect.sleep(RECONNECT_AFTER);
  }).pipe(Effect.forever);
  const visits = visitsOf(workload, trace.outages);
  const phone = Effect.forEach(
    visits,
    ({ fromMs, toMs }) =>
      until(fromMs).pipe(
        Effect.andThen(stayConnected),
        Effect.raceFirst(until(Math.min(toMs, trace.seconds * 1_000))),
      ),
    { discard: true },
  );
  yield* Effect.forEach(requested, ({ atMs }, index) =>
    until(atMs).pipe(
      Effect.andThen(
        Effect.suspend(
          () =>
            session?.client[WS_METHODS.projectsReadFile]({
              cwd: server.project,
              relativePath: `requested-${index}.txt`,
            }) ?? Effect.void,
        ),
      ),
      Effect.ignore,
      Effect.forkScoped,
    ),
  );

  if ((yield* Clock.currentTimeMillis) > startAt) {
    return yield* new MetricsError({ message: "the machine was too busy to start in time" });
  }
  yield* Console.error(`replaying ${trace.seconds} s`);
  yield* followTrace(link, playable.steps, trace.outages, startAt).pipe(Effect.forkScoped);
  const spent = yield* Effect.gen(function* () {
    yield* until(0);
    const before = yield* readTraffic;
    watch.staleness = [];
    watch.receivedAt = [];
    watch.items = 0;
    yield* until(trace.seconds * 1_000);
    return trafficBetween(before, yield* readTraffic);
  }).pipe(
    Effect.zip(phone, { concurrent: true }),
    Effect.map(([traffic]) => traffic),
  );

  // The server writes its last records when it stops.
  yield* server.stop;
  const timeline = yield* readServerTimeline(server.logs);
  const sentMeanwhile = cutWorkload(timeline, startAt, startAt + trace.seconds * 1_000);
  const ages = updateAges(
    watch.staleness.map((ms, index) => {
      const received = watch.receivedAt[index]! - startAt;
      return [received - ms, received] as const;
    }),
    trace.outages,
  );
  return {
    downPackets: spent.down.packets,
    upPackets: spent.up.packets,
    downBytes: spent.down.bytes,
    upBytes: spent.up.bytes,
    stalenessMsMean: ages.mean === null ? null : round(ages.mean, 0),
    stalenessMsP95: ages.p95,
    worstStalenessInOutageMs: ages.worstInOutage,
    disconnects,
    updates: watch.items,
    measuredRateShare: round(playable.measuredShare, 2),
    server:
      sentMeanwhile === undefined ? null : summarize(sentMeanwhile, visits.length, trace.outages),
  };
});

const decodeTrace = decodeJson(LinkTrace);
export const readTrace = Effect.fn("linkMetrics.readTrace")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(Effect.flatMap(decodeTrace));
});
const writeTrace = Effect.fn("linkMetrics.writeTrace")(function* (file: string, trace: LinkTrace) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, `${encodeJson(trace)}\n`);
});
const workloadOf = (trace: LinkTrace) =>
  trace.workload === undefined
    ? Effect.fail(
        new MetricsError({ message: "the trace holds no server timeline, so nothing to replay" }),
      )
    : Effect.succeed(trace.workload);

/** Runs a script here on a checkout in a network of its own and returns the report it printed. */
export const runInNamespace = Effect.fn("linkMetrics.runInNamespace")(function* (
  checkout: string,
  flags: ReadonlyArray<string>,
  script = "link-metrics.ts",
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  if ((yield* HostProcess.Platform) !== "linux") {
    return yield* new MetricsError({ message: "netem is Linux only" });
  }
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "unshare",
      [
        "-rn",
        yield* HostProcess.ExecutablePath,
        "--import",
        path.join(import.meta.dirname, "checkout-modules.ts"),
        path.join(import.meta.dirname, script),
        "--checkout",
        checkout,
        ...flags,
      ],
      {
        env: { [IN_NAMESPACE]: "true", T3_LINK_METRICS_CHECKOUT: checkout },
        extendEnv: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
      },
    ),
  );
  const [printed, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new MetricsError({ message: "the run inside the namespace failed" });
  }
  return printed.trim();
}, Effect.scoped);

export const ownCheckout = Effect.map(Path.Path, (path) =>
  path.resolve(import.meta.dirname, "../../.."),
);
const assumeKbitFlag = Flag.Int("assume-kbit").pipe(
  Flag.withDescription(
    "Rate to replay where the recording only has a lower bound; by default the nearest measured one.",
  ),
  Flag.optional,
);
const runFlags = {
  profile: Flag.Literals("profile", Object.keys(PROFILES) as [ProfileName, ...ProfileName[]]).pipe(
    Flag.withDefault("slow-3g" as ProfileName),
  ),
  trace: Flag.String("trace").pipe(
    Flag.withDescription(
      "Replay a recorded link and what was sent over it (see `convert`) instead of a profile.",
    ),
    Flag.optional,
  ),
  assumeKbit: assumeKbitFlag,
  answer: Flag.Literals("answer", Object.keys(ANSWERS) as [AnswerName, ...AnswerName[]]).pipe(
    Flag.withDescription("Whether the working thread writes short messages or one long answer."),
    Flag.withDefault("short" as AnswerName),
  ),
  compression: Flag.Literals("compression", ["on", "off"]).pipe(
    Flag.withDescription(
      "Off is what a client gets through a proxy that drops WebSocket compression.",
    ),
    Flag.withDefault("on" as Compression),
  ),
  format: Flag.Literals("format", ["json", "compact"]).pipe(
    Flag.withDescription(
      "Compact is what the mobile app asks for; web and desktop use JSON. Default: json for a profile, and for a trace what the checkout's mobile app asks for.",
    ),
    Flag.optional,
  ),
  seconds: Flag.Int("seconds").pipe(
    Flag.withDescription("Length of the idle and working windows of a profile."),
    Flag.withDefault(60),
  ),
};
interface RunInput {
  readonly profile: ProfileName;
  readonly trace: Option.Option<string>;
  readonly assumeKbit: Option.Option<number>;
  readonly answer: AnswerName;
  readonly compression: Compression;
  readonly format: Option.Option<Format>;
  readonly seconds: number;
}
const toFlags = (input: RunInput) => [
  "--profile",
  input.profile,
  "--answer",
  input.answer,
  "--seconds",
  `${input.seconds}`,
  "--compression",
  input.compression,
  ...Option.match(input.format, { onNone: () => [], onSome: (format) => ["--format", format] }),
  ...Option.match(input.trace, { onNone: () => [], onSome: (file) => ["--trace", file] }),
  ...Option.match(input.assumeKbit, {
    onNone: () => [],
    onSome: (kbit) => ["--assume-kbit", `${kbit}`],
  }),
];

const runInside = Effect.fn("linkMetrics.runInside")(function* (checkout: string, input: RunInput) {
  const trace = Option.isSome(input.trace) ? yield* readTrace(input.trace.value) : undefined;
  const workload = trace && (yield* workloadOf(trace));
  // Loaded on demand, because a checkout from before the format has no such module.
  const loaded = yield* Effect.tryPromise({
    try: () => import("@t3tools/client-runtime/compact-wire"),
    catch: (cause) => new MetricsError({ message: "no compact format", cause }),
  }).pipe(Effect.option);
  const compact =
    Option.getOrElse(input.format, () => (workload ? "compact" : "json")) === "compact"
      ? Option.getOrUndefined(loaded)
      : undefined;
  const format: Format = compact ? "compact" : "json";
  // One for every connection, as in the clients: it keeps what a reconnect need not send again.
  const layerSession = RpcSession.layer({
    environmentThemes: true,
    usageLimitSources: true,
    usageLimitsCommand: true,
    ...(compact ? { compactWire: compact.compactWireSerialization, deferDetails: true } : {}),
  }).pipe(Layer.provide(layerWebSocket(input.compression)));
  const report =
    trace && workload
      ? yield* replay(checkout, trace, workload, Option.getOrUndefined(input.assumeKbit)).pipe(
          Effect.provide(layerSession),
        )
      : yield* measure(
          checkout,
          input.profile,
          input.seconds,
          input.answer,
          format === "compact" ? "mobile" : "web",
        ).pipe(Effect.provide(layerSession));
  return { compression: input.compression, format, ...report };
});

const rootCommand = Command.make(
  "link-metrics",
  { ...runFlags, checkout: Flag.String("checkout").pipe(Flag.optional) },
  Effect.fn("linkMetrics.run")(function* (input) {
    const path = yield* Path.Path;
    const measured = Option.isSome(input.checkout)
      ? path.resolve(input.checkout.value)
      : yield* ownCheckout;
    if (yield* Config.Boolean(IN_NAMESPACE).pipe(Config.withDefault(false))) {
      yield* Console.log(encodeJson(yield* runInside(measured, input)));
    } else yield* Console.log(yield* runInNamespace(measured, toFlags(input)));
  }, Effect.scoped),
).pipe(
  Command.withDescription(
    "Run the real server and one client over a shaped loopback in a private network namespace (no root needed) and print the packets and bytes each direction spends, and how stale the client gets.",
  ),
);

const Replayed = Schema.Struct({ server: Schema.NullOr(Recorded) });
const versionOf = Effect.fn("linkMetrics.versionOf")(function* (checkout: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifest = yield* fs
    .readFileString(path.join(checkout, "apps/server/package.json"))
    .pipe(Effect.flatMap(decodeJson(Schema.Struct({ version: Schema.String }))));
  return manifest.version;
});
const range = (values: ReadonlyArray<number>) =>
  values.length === 0 ? "–" : `${cell(Math.min(...values))} to ${cell(Math.max(...values))}`;

const validateCommand = Command.make(
  "validate",
  {
    trace: Argument.String("trace"),
    checkout: Argument.String("checkout").pipe(
      Argument.withDescription("The version that was live while the trace was recorded."),
    ),
    runs: Flag.Int("runs").pipe(Flag.withDefault(4)),
    assumeKbit: assumeKbitFlag,
  },
  Effect.fn("linkMetrics.validate")(function* (input) {
    const path = yield* Path.Path;
    const trace = yield* readTrace(input.trace);
    const workload = yield* workloadOf(trace);
    const checkout = path.resolve(input.checkout);
    const checkoutVersion = yield* versionOf(checkout);
    const flags = [
      "--trace",
      path.resolve(input.trace),
      "--format",
      workload.compact ? "compact" : "json",
      ...Option.match(input.assumeKbit, {
        onNone: () => [],
        onSome: (kbit) => ["--assume-kbit", `${kbit}`],
      }),
    ];
    const replayed = yield* Effect.forEach(
      Array.from({ length: input.runs }),
      () => runInNamespace(checkout, flags).pipe(Effect.flatMap(decodeJson(Replayed))),
      { concurrency: 2 },
    );
    const summaries = replayed.flatMap(({ server }) => server ?? []);
    const { rows, problems } = compareToRecording(
      summarize(workload, visitsOf(workload, trace.outages).length, trace.outages),
      summaries,
    );
    if (checkoutVersion !== workload.serverVersion) {
      yield* Console.log(
        `This checkout is ${checkoutVersion}, but ${workload.serverVersion} made the recording.\n`,
      );
    }
    yield* Console.log(
      [
        `| ${summaries.length} replays | recorded | replayed | lowest to highest |`,
        "| :-- | --: | --: | --: |",
        ...rows.map(
          ({ metric, recorded, replayed, lowest, highest }) =>
            `| ${metric} | ${cell(recorded)} | ${cell(replayed)} | ${cell(lowest)} to ${cell(highest)} |`,
        ),
        "",
        problems.length === 0
          ? "The replay matches the recording, so this trace can compare versions."
          : `UNUSABLE for comparison, the replay does not match the recording:\n- ${problems.join("\n- ")}`,
      ].join("\n"),
    );
    yield* writeTrace(input.trace, {
      ...trace,
      validation: { usable: problems.length === 0, checkoutVersion, problems },
    });
    if (problems.length > 0) return yield* new MetricsError({ message: "the trace is unusable" });
  }),
).pipe(
  Command.withDescription(
    "Replay a trace on the version that was live when it was recorded and compare with what that server saw then. Marks the trace usable or not, which `ab` checks.",
  ),
);

// Shown with their range only: more updates are not worse, and an outage never ends the same twice.
const NOT_COMPARED = /(^|\.)(seconds|updates|measuredRateShare|worst\w*InOutageMs)$/;
/** Every number of a report under its path. */
const flatten = (report: unknown, prefix = ""): ReadonlyArray<readonly [string, number]> =>
  typeof report === "number"
    ? [[prefix, report]]
    : typeof report === "object" && report !== null
      ? Object.entries(report).flatMap(([key, value]) =>
          flatten(value, prefix === "" ? key : `${prefix}.${key}`),
        )
      : [];

const abCommand = Command.make(
  "ab",
  {
    ...runFlags,
    checkoutA: Argument.String("checkout-a").pipe(Argument.withDescription("Baseline checkout.")),
    checkoutB: Argument.String("checkout-b").pipe(Argument.withDescription("Candidate checkout.")),
    rounds: Flag.Int("rounds").pipe(
      Flag.withDescription("Rounds; each runs A and B at the same time, so load hits both."),
      Flag.withDefault(4),
    ),
  },
  Effect.fn("linkMetrics.ab")(function* (input) {
    const path = yield* Path.Path;
    if (Option.isSome(input.trace)) {
      const { validation } = yield* readTrace(input.trace.value);
      if (!validation?.usable) {
        return yield* new MetricsError({
          message: validation
            ? `this trace is unusable for comparison: ${validation.problems.join("; ")}`
            : "run `validate` on this trace first: nobody knows yet whether its replay is right",
        });
      }
    }
    const flags = toFlags({
      ...input,
      trace: Option.map(input.trace, (file) => path.resolve(file)),
    });
    const sides = [new Map<string, Array<number>>(), new Map<string, Array<number>>()] as const;
    for (let index = 1; index <= input.rounds; index += 1) {
      yield* Console.error(`round ${index}/${input.rounds}`);
      const reports = yield* Effect.forEach(
        [input.checkoutA, input.checkoutB],
        (checkout) =>
          runInNamespace(path.resolve(checkout), flags).pipe(
            Effect.flatMap(decodeJson(JsonObject)),
          ),
        { concurrency: 2 },
      );
      for (const [side, report] of reports.entries()) {
        for (const [metric, value] of flatten(report)) {
          const values = sides[side]!.get(metric) ?? [];
          values.push(value);
          sides[side]!.set(metric, values);
        }
      }
    }
    const compared = (side: ReadonlyMap<string, ReadonlyArray<number>>) =>
      new Map([...side].filter(([metric]) => !NOT_COMPARED.test(metric)));
    const { table } = compareSeries(compared(sides[0]), compared(sides[1]), [
      `${input.rounds} runs a side, lower is better`,
    ]);
    yield* Console.log(
      [
        table,
        "",
        "| lowest to highest | A | B |",
        "| :-- | --: | --: |",
        ...[...sides[0].keys()].map(
          (metric) =>
            `| ${metric} | ${range(sides[0].get(metric) ?? [])} | ${range(sides[1].get(metric) ?? [])} |`,
        ),
      ].join("\n"),
    );
  }),
).pipe(
  Command.withDescription(
    "Compare two checkouts over the same profile or trace. Server and client come from each checkout, whose dependencies must be installed; the benchmark comes from this one.",
  ),
);

const convertCommand = Command.make(
  "convert",
  {
    pcap: Flag.String("pcap").pipe(
      Flag.withDescription("Capture from the gateway; repeat for several files."),
      Flag.atLeast(0),
    ),
    timeline: Flag.String("timeline").pipe(
      Flag.withDescription("client-timeline-*.ndjson of the server; repeat for several days."),
      Flag.atLeast(0),
    ),
    at: Flag.String("at").pipe(
      Flag.withDescription("When to start, as ISO time. Default: the connection sent the most."),
      Flag.optional,
    ),
    seconds: Flag.Int("seconds").pipe(Flag.withDefault(60)),
    port: Flag.Int("port").pipe(
      Flag.withDescription("Port the phone connected to at the gateway."),
      Flag.withDefault(443),
    ),
    out: Flag.String("out").pipe(Flag.withDefault("link-trace.json")),
  },
  Effect.fn("linkMetrics.convert")(function* (input) {
    const fs = yield* FileSystem.FileSystem;
    const texts = yield* Effect.forEach(input.timeline, (file) => fs.readFileString(file));
    const connections = yield* Effect.try({
      try: () => readTimeline(texts.join("\n")),
      catch: (cause) => new MetricsError({ message: "unreadable server timeline", cause }),
    });
    for (const { openedAt, closedAt, end, frames } of connections) {
      yield* Console.error(
        `${DateTime.formatIso(DateTime.makeUnsafe(openedAt))}  ${round((closedAt - openedAt) / 1_000, 0)} s  ${frames.length} frames  ${end}`,
      );
    }
    const files = (yield* Effect.forEach(input.pcap, (file) => fs.readFile(file))).map((bytes) =>
      Buffer.from(bytes),
    );
    const capture = (from: number, to: number) =>
      Effect.try({
        try: () => readCapture(files, { port: input.port, from, to }),
        catch: (cause) => new MetricsError({ message: "unreadable capture", cause }),
      });
    const busiest = connections.toSorted((a, b) => b.frames.length - a.frames.length)[0];
    const from = Option.isSome(input.at)
      ? Date.parse(input.at.value)
      : (busiest?.openedAt ?? (yield* capture(0, Infinity)).sent[0]?.at[0]);
    if (from === undefined || Number.isNaN(from)) {
      return yield* new MetricsError({ message: "no phone connection found, or --at is no time" });
    }
    const to = from + input.seconds * 1_000;
    const sameTime = connections.filter(
      ({ openedAt, closedAt }) => openedAt < to && closedAt > from,
    );
    const device = sameTime.toSorted((a, b) => b.frames.length - a.frames.length)[0]?.device;
    if (new Set(sameTime.map((connection) => connection.device)).size > 1) {
      yield* Console.error("Several phones were connected; using the one that was sent the most.");
    }
    const workload = cutWorkload(
      sameTime.filter((connection) => connection.device === device),
      from,
      to,
    );
    const phone = files.length > 0 ? yield* capture(from, to) : undefined;
    if (phone?.sent.length === 0) {
      return yield* new MetricsError({
        message: "the capture holds no phone traffic at that time",
      });
    }
    if (!phone && !workload) {
      return yield* new MetricsError({ message: "pass --pcap, --timeline or both" });
    }
    const observed = phone ?? { ...observeFrames(workload!, from), addressChanges: [] };
    const { packets, ...link } = traceLink({ ...observed, from, to });
    const unknowns = describeUnknowns({
      ...link,
      packets,
      fromCapture: phone !== undefined,
      addressChanges: observed.addressChanges.length,
    });
    yield* writeTrace(input.out, {
      version: 1,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(from)),
      seconds: input.seconds,
      sources: [...(phone ? ["capture"] : []), ...(workload ? ["timeline"] : [])],
      ...link,
      addressChangesMs: observed.addressChanges.map((at) => at - from),
      unknowns,
      ...(workload ? { workload } : {}),
    });
    const measured = link.steps.filter(({ rate }) => rate === "measured").map(({ kbit }) => kbit);
    yield* Console.log(
      [
        `${input.out}: ${input.seconds} s`,
        `delay one way ${range(link.steps.map(({ delayMs }) => delayMs))} ms`,
        `rate ${measured.length > 0 ? `${range(measured)} kbit/s where measured` : "never measured"}`,
        `loss up to ${Math.max(...link.steps.map(({ lossPercent }) => lossPercent))}%`,
        ...link.outages.map(
          ({ startMs, endMs, startWithinMs, endWithinMs }) =>
            `outage from ${round(startMs / 1_000)} s (±${round(startWithinMs / 1_000)}) to ${round(endMs / 1_000)} s (±${round(endWithinMs / 1_000)})`,
        ),
        "",
        "What this trace cannot tell:",
        ...unknowns.map((unknown) => `- ${unknown}`),
      ].join("\n"),
    );
  }),
).pipe(
  Command.withDescription(
    "Turn a headers-only gateway capture, a server timeline or both into a link trace. Lists the recorded connections, so --at can pick one.",
  ),
);

const command = rootCommand.pipe(
  Command.withSubcommands([convertCommand, validateCommand, abCommand]),
);

if (import.meta.main) {
  Command.run(command, { version: "1" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}

#!/usr/bin/env node
// Measures what one decision tapped without a connection costs, and how long it takes to arrive, on
// different kinds of radio: the real server, relay and outbox, with radio.py between them.
//
//   vp run report:decision [--radio 3g,satellite-phone] [--trials 10] [--phones 2]
//
// `https` is what the app does where packets cannot get through. `check` downloads 30 KB once a
// second like the published drive tests of T-Mobile's Starlink service, whose median is 922 ms.
// See docs/internals/16_performance-regressions.md.
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalTimersInEffect:off globalRandom:off globalConsole:off globalFetch:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeDgram from "node:dgram";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import { resolveRemoteWebSocketConnectionUrl } from "@t3tools/client-runtime/authorization";
import { BearerConnectionTarget, EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import {
  DecisionOutboxStore,
  DevicePacketError,
  DevicePackets,
  type DevicePacketsShape,
  makeDecisionOutboxStore,
} from "@t3tools/client-runtime/platform";
import { EnvironmentRpcUnavailableError, layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { createDecisionOutbox } from "@t3tools/client-runtime/state/decision-outbox";
import { provideAtomRuntime } from "@t3tools/client-runtime/state/runtime";
import { DpopProof } from "@t3tools/client-runtime/relay";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  CommandId,
  DEVICE_PACKET_PROXY_HEADER,
  type DevicePacketPass,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import {
  DEVICE_PASS_RANDOM_BYTES,
  makeDevicePassKeys,
  openDevicePass,
} from "@t3tools/shared/devicePacketPass";
import type { DpopPublicJwk } from "@t3tools/shared/dpopCommon";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Atom, AtomRegistry } from "effect/reactivity";

const ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const RADIO = NodePath.join(import.meta.dirname, "radio.py");
const RELAY = NodePath.join(ROOT, "scripts/gateway/device-packet-relay.py");
const RADIOS =
  "3g,lte-weak,satellite-phone,satellite-phone-trees,satellite-dish,satellite-high-orbit";
const GATEWAY = "10.99.0.1";
const GATEWAY_PORT = 8443;
const SERVER_PORT = 8080;
const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000];
const GIVE_UP_MS = 90_000;
/** Makes the self-signed certificate as long as the gateway's real chain. */
const CERTIFICATE_NAMES = 145;

type Mode = "https" | "packet" | "check";
interface Target {
  readonly environmentId: string;
  readonly token: string;
  readonly pass: { readonly sessionId: string; readonly key: string };
}
interface Trial {
  readonly delivered: boolean;
  readonly ms: number;
}

const { values: flags } = NodeUtil.parseArgs({
  options: {
    radio: { type: "string", default: RADIOS },
    mode: { type: "string", default: "https,packet" },
    trials: { type: "string", default: "8" },
    phones: { type: "string", default: "2" },
    seconds: { type: "string", default: "45" },
    phone: { type: "string" },
    "radio-pid": { type: "string" },
  },
});

const environment = () => {
  const dropped = new Set(["T3CODE_HOME", "XDG_CONFIG_HOME", "VITE_HTTP_URL", "VITE_WS_URL"]);
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !dropped.has(name)));
};

/** Sends as OkHttp and URLSession do: requests to one host share a connection. */
const fetchOver = (agent: NodeHttps.Agent) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = Buffer.from(await new Response(init?.body).arrayBuffer());
    return new Promise<Response>((resolve, reject) => {
      const headers: Record<string, string> = Object.fromEntries(new Headers(init?.headers));
      if (body.length > 0) headers["content-length"] = `${body.length}`;
      const request = NodeHttps.request(
        input instanceof Request ? input.url : input,
        { method: init?.method ?? "GET", headers, agent, rejectUnauthorized: false },
        (answer) => {
          const chunks: Array<Buffer> = [];
          answer.on("data", (chunk: Buffer) => chunks.push(chunk));
          answer.on("error", reject);
          answer.on("end", () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: answer.statusCode ?? 500,
                headers: { "content-type": answer.headers["content-type"] ?? "" },
              }),
            ),
          );
        },
      );
      request.on("error", reject);
      init?.signal?.addEventListener("abort", () => request.destroy(new Error("aborted")));
      request.end(body);
    });
  }) as typeof globalThis.fetch;

/** What the native module does on the phone. */
const sendPacket: DevicePacketsShape["exchange"] = ({ host, port, packet, sendAtMs, giveUpMs }) =>
  Effect.callback<Uint8Array, DevicePacketError>((resume) => {
    const socket = NodeDgram.createSocket("udp4");
    const timers = sendAtMs.map((at) => setTimeout(() => socket.send(packet, port, host), at));
    const stop = () => {
      timers.forEach(clearTimeout);
      socket.close();
    };
    const finish = (result: Effect.Effect<Uint8Array, DevicePacketError>) => {
      stop();
      resume(result);
    };
    const silence = Effect.fail(new DevicePacketError({ cause: "silence" }));
    timers.push(setTimeout(() => finish(silence), giveUpMs));
    socket.on("message", (answer) => finish(Effect.succeed(new Uint8Array(answer))));
    socket.on("error", () => undefined);
    return Effect.sync(stop);
  });

const makeDecisionTrial = (target: Target, mode: Mode) => {
  const environmentId = EnvironmentId.make(target.environmentId);
  const httpBaseUrl = `https://${GATEWAY}:${GATEWAY_PORT}`;
  const packets: DevicePacketsShape = {
    routeTo: () =>
      Effect.succeedSome({ environmentId, host: GATEWAY, port: GATEWAY_PORT, ...target.pass }),
    passKey: Effect.succeed("unused"),
    acceptPass: () => Effect.void,
    exchange: sendPacket,
  };
  return async (sleepRadio: () => void): Promise<Trial> => {
    const agent = new NodeHttps.Agent({ keepAlive: true, maxSockets: 1 });
    let stored: string | null = null;
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
          run: () => Effect.never,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(NodeCrypto.randomBytes(size))),
        ),
        Layer.succeed(
          DecisionOutboxStore,
          makeDecisionOutboxStore((next) =>
            Effect.sync(() => {
              stored = next(stored) ?? stored;
            }),
          ),
        ),
        Layer.succeed(DevicePackets, mode === "packet" ? packets : null),
        layerRemoteHttpClient(fetchOver(agent)),
      ),
    );
    const prepare = Effect.gen(function* () {
      yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl });
      const socketUrl = yield* resolveRemoteWebSocketConnectionUrl({
        wsBaseUrl: httpBaseUrl.replace("https", "wss"),
        httpBaseUrl,
        bearerToken: target.token,
        connectionMethod: "direct",
      });
      return {
        environmentId,
        label: "bench",
        httpBaseUrl,
        socketUrl,
        httpAuthorization: { _tag: "Bearer" as const, token: target.token },
        target: new BearerConnectionTarget({
          environmentId,
          label: "bench",
          connectionId: "bench",
        }),
      };
    });
    const registry = AtomRegistry.make();
    const outbox = createDecisionOutbox({
      runtime,
      exchangeSupportedAtom: () => Atom.make<boolean | null>(true),
    });
    const input = {
      threadId: ThreadId.make(NodeCrypto.randomUUID()),
      requestId: RuntimeRequestId.make(NodeCrypto.randomUUID()),
      commandId: CommandId.make(NodeCrypto.randomUUID()),
      decision: "accept" as const,
    };
    await Effect.runPromise(
      outbox
        .keepUntilDelivered(
          {
            label: "respond",
            run: () =>
              Effect.fail(
                new EnvironmentRpcUnavailableError({ environmentId, message: "offline" }),
              ),
          },
          (tapped: { readonly input: typeof input }) => ({
            command: { type: "runtime-request.respond", ...tapped.input },
          }),
        )
        .run(registry, { environmentId, input }),
    );
    sleepRadio();
    const startedAt = performance.now();
    const checkIn = outbox.checkIn(registry, environmentId, prepare, undefined).pipe(
      provideAtomRuntime(registry, runtime),
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    );
    let delivered = false;
    for (let failures = 0; performance.now() - startedAt < GIVE_UP_MS; failures += 1) {
      delivered = await Effect.runPromise(checkIn);
      if (delivered) break;
      await NodeTimersPromises.setTimeout(
        RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)],
      );
    }
    const ms = performance.now() - startedAt;
    registry.dispose();
    agent.destroy();
    return { delivered, ms };
  };
};

const makeCheckTrial = () => {
  const fetch = fetchOver(new NodeHttps.Agent({ keepAlive: true, maxSockets: 1 }));
  return async (): Promise<Trial> => {
    const startedAt = performance.now();
    await (await fetch(`https://${GATEWAY}:${GATEWAY_PORT}/30kb`)).arrayBuffer();
    return { delivered: true, ms: performance.now() - startedAt };
  };
};

/** Runs in the phone's network namespace and prints its trials. */
async function phone(targetFile: string, mode: Mode, radioPid: number) {
  const target = JSON.parse(NodeFS.readFileSync(targetFile, "utf8")) as Target;
  const trial = mode === "check" ? makeCheckTrial() : makeDecisionTrial(target, mode);
  const stopAt = performance.now() + Number(flags.seconds) * 1_000;
  if (mode === "check") await trial(() => undefined);
  const trials: Array<Trial> = [];
  while (trials.length < Number(flags.trials) && performance.now() < stopAt) {
    const { ms } = trials[trials.push(await trial(() => process.kill(radioPid, "SIGUSR1"))) - 1]!;
    // Decisions start anywhere between two beam changes.
    const pause = mode === "check" ? Math.max(0, 1_000 - ms) : 300 + Math.random() * 1_700;
    await NodeTimersPromises.setTimeout(pause);
  }
  console.log(JSON.stringify(trials));
  process.exit(0);
}

const run = (command: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(command, args, { stdio: ["ignore", "pipe", "inherit"] }).toString();
const firstLine = (child: NodeChildProcess.ChildProcess) =>
  new Promise<string>((resolve, reject) => {
    let text = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      if (text.includes("\n")) resolve(text);
    });
    child.on("exit", () => reject(new Error("exited before it said anything")));
  });
const start = (command: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });

async function startServer(home: string): Promise<Target> {
  const env = {
    ...environment(),
    HOME: home,
    OTEL_SDK_DISABLED: "true",
    T3CODE_DEV_SEED: "0",
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
  };
  const cwd = NodePath.join(ROOT, "apps/server");
  const base = ["--base-dir", NodePath.join(home, "base")];
  const listen = ["--port", `${SERVER_PORT}`, "--host", "127.0.0.1"];
  NodeChildProcess.spawn(process.execPath, ["src/bin.ts", "serve", ...base, ...listen], {
    cwd,
    env,
    stdio: "ignore",
  });
  const origin = `http://127.0.0.1:${SERVER_PORT}`;
  let environmentId: string | undefined;
  for (let attempt = 0; environmentId === undefined; attempt += 1) {
    if (attempt === 300) throw new Error("the server never answered");
    await NodeTimersPromises.setTimeout(100);
    environmentId = await fetch(`${origin}/.well-known/t3/environment`).then(
      async (response) => ((await response.json()) as { environmentId: string }).environmentId,
      () => undefined,
    );
  }
  const token = NodeChildProcess.execFileSync(
    process.execPath,
    ["src/bin.ts", "auth", "session", "issue", "--token-only", ...base],
    { cwd, env },
  )
    .toString()
    .trim();
  const pairing = NodeChildProcess.execFileSync(
    process.execPath,
    ["src/bin.ts", "auth", "pairing", "create", ...base],
    { cwd, env },
  )
    .toString()
    .match(/^Token: (\S+)$/m)![1]!;
  return { environmentId, token, pass: await pairForPackets(origin, pairing) };
}

/** Pairs as the phone does, since only a session with a proof key gets a packet key. */
async function pairForPackets(origin: string, pairing: string): Promise<Target["pass"]> {
  const pair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const proofKey = {
    publicJwk: pair.publicKey.export({ format: "jwk" }) as DpopPublicJwk,
    sign: (data: Uint8Array) =>
      Effect.sync(
        () =>
          new Uint8Array(
            NodeCrypto.sign("sha256", data, { key: pair.privateKey, dsaEncoding: "ieee-p1363" }),
          ),
      ),
  };
  const post = async <Answer>(
    path: string,
    init: RequestInit,
    claims?: { readonly accessToken: string; readonly devicePassKey: string },
  ) => {
    const url = `${origin}${path}`;
    const dpop = await Effect.runPromise(
      DpopProof.createProof({ method: "POST", url, key: proofKey, ...claims }).pipe(
        Effect.provide(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto)),
      ),
    );
    const response = await fetch(url, {
      method: "POST",
      ...init,
      headers: { ...init.headers, dpop },
    });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return (await response.json()) as Answer;
  };
  const { access_token: accessToken } = await post<{ access_token: string }>("/oauth/token", {
    body: new URLSearchParams({
      grant_type: AuthTokenExchangeGrantType,
      subject_token: pairing,
      subject_token_type: AuthEnvironmentBootstrapTokenType,
      requested_token_type: AuthAccessTokenType,
    }),
  });
  const keys = makeDevicePassKeys(new Uint8Array(NodeCrypto.randomBytes(DEVICE_PASS_RANDOM_BYTES)));
  const { devicePacket } = await post<{ devicePacket: DevicePacketPass }>(
    "/api/auth/websocket-ticket/rpc",
    { headers: { authorization: `DPoP ${accessToken}`, [DEVICE_PACKET_PROXY_HEADER]: "1" } },
    { accessToken, devicePassKey: keys.publicKey },
  );
  const key = openDevicePass({ ...devicePacket, keys })!;
  return { sessionId: devicePacket.sessionId, key: Buffer.from(key).toString("base64url") };
}

function startGateway(home: string) {
  const [key, cert] = ["key.pem", "cert.pem"].map((name) => NodePath.join(home, name)) as [
    string,
    string,
  ];
  const names = Array.from(
    { length: CERTIFICATE_NAMES },
    () => `DNS:${NodeCrypto.randomBytes(9).toString("hex")}.test`,
  );
  NodeChildProcess.execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"].concat(
      ["-days", "2", "-subj", "/CN=gateway", "-addext", `subjectAltName=${names.join(",")}`],
      ["-keyout", key, "-out", cert],
    ),
    { stdio: "ignore" },
  );
  const agent = new NodeHttp.Agent({ keepAlive: true });
  const download = NodeCrypto.randomBytes(30_000);
  NodeHttps.createServer(
    { key: NodeFS.readFileSync(key), cert: NodeFS.readFileSync(cert) },
    (incoming, outgoing) => {
      if (incoming.url === "/30kb") {
        outgoing.end(download);
        return;
      }
      const headers = { ...incoming.headers, [DEVICE_PACKET_PROXY_HEADER]: "1" };
      const { url: path, method } = incoming;
      const request = NodeHttp.request(
        { agent, port: SERVER_PORT, path, method, headers },
        (answer) => {
          outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(outgoing);
        },
      );
      request.on("error", () => outgoing.destroy());
      incoming.on("error", () => request.destroy());
      outgoing.on("error", () => request.destroy());
      incoming.pipe(request);
    },
  ).listen(GATEWAY_PORT, "0.0.0.0");
  start("python3", RELAY, `${GATEWAY_PORT}`, `http://127.0.0.1:${SERVER_PORT}`);
}

interface Traffic {
  readonly packets: number;
  readonly bytes: number;
}

/** One phone behind its own radio. The radio's far end forwards to the gateway. */
async function usePhone(index: number, radioName: string, mode: Mode, targetFile: string) {
  const namespace = async () => {
    const holder = start("unshare", "-n", "sh", "-c", "ip link set lo up; echo; exec sleep 900");
    await firstLine(holder);
    return holder;
  };
  const [near, far] = await Promise.all([namespace(), namespace()]);
  const inside = (holder: NodeChildProcess.ChildProcess) => ["-t", `${holder.pid}`, "-n"];
  const [here, there] = [`10.50.${index}.1`, `10.50.${index}.2`];
  const link = `phone${index}`;
  run("ip", "link", "add", link, "type", "veth", "peer", "name", "out", "netns", `${far.pid}`);
  run("ip", "addr", "add", `${here}/30`, "dev", link);
  run("ip", "link", "set", link, "up");
  const setUp = [
    `ip addr add ${there}/30 dev out`,
    "ip link set out up",
    "echo 1 > /proc/sys/net/ipv4/ip_forward",
    `iptables -t nat -A PREROUTING -d ${GATEWAY} -j DNAT --to ${here}`,
    "iptables -t nat -A POSTROUTING -o out -j MASQUERADE",
  ].join(" && ");
  run("nsenter", ...inside(far), "sh", "-c", setUp);
  const radio = start("nsenter", ...inside(far), "python3", RADIO, `${near.pid}`, radioName);
  await firstLine(radio);
  const client = start(
    "nsenter",
    ...inside(near),
    process.execPath,
    import.meta.filename,
    "--phone",
    targetFile,
    "--mode",
    mode,
    "--radio-pid",
    `${radio.pid}`,
    "--trials",
    flags.trials,
    "--seconds",
    flags.seconds,
  );
  const trials = JSON.parse(await firstLine(client)) as ReadonlyArray<Trial>;
  const counted = firstLine(radio);
  radio.kill("SIGTERM");
  const traffic = JSON.parse(await counted) as { readonly up: Traffic; readonly down: Traffic };
  near.kill();
  far.kill();
  return { radioName, mode, trials, traffic };
}

async function main() {
  if (process.env.T3_DECISION_NAMESPACE === undefined) {
    const inner = NodeChildProcess.spawn(
      "unshare",
      ["-Urn", "--pid", "--fork", "--kill-child", "--mount-proc", process.execPath].concat(
        process.argv.slice(1),
      ),
      {
        stdio: ["ignore", "inherit", "inherit"],
        env: { ...process.env, T3_DECISION_NAMESPACE: "1" },
      },
    );
    process.exitCode = await new Promise<number>((resolve) =>
      inner.on("exit", (code) => resolve(code ?? 1)),
    );
    return;
  }
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "report-decision-"));
  process.on("exit", () => NodeFS.rmSync(home, { recursive: true, force: true }));
  run("ip", "link", "set", "lo", "up");
  const targetFile = NodePath.join(home, "target.json");
  startGateway(home);
  NodeFS.writeFileSync(targetFile, JSON.stringify(await startServer(home)));

  const cases = flags.radio
    .split(",")
    .flatMap((radio) => flags.mode.split(",").map((mode) => ({ radio, mode: mode as Mode })));
  let index = 0;
  const results = await Promise.all(
    cases.flatMap(({ radio, mode }) =>
      Array.from({ length: Number(flags.phones) }, () =>
        usePhone((index += 1), radio, mode, targetFile),
      ),
    ),
  );
  const rows = cases.map(({ radio, mode }) => {
    const own = results.filter((result) => result.radioName === radio && result.mode === mode);
    const trials = own.flatMap((result) => result.trials);
    const times = trials.filter((trial) => trial.delivered).map((trial) => trial.ms);
    const sorted = times.toSorted((a, b) => a - b);
    const seconds = (share: number) =>
      (
        (sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? NaN) / 1_000
      ).toFixed(2);
    const each = (pick: (traffic: (typeof own)[number]["traffic"]) => number) =>
      (own.reduce((sum, { traffic }) => sum + pick(traffic), 0) / trials.length).toFixed(1);
    return {
      radio,
      mode,
      delivered: `${times.length}/${trials.length}`,
      "typical s": seconds(0.5),
      "p90 s": seconds(0.9),
      "slowest s": seconds(1),
      "packets up": each(({ up }) => up.packets),
      "packets down": each(({ down }) => down.packets),
      bytes: each(({ up, down }) => up.bytes + down.bytes),
    };
  });
  console.table(rows);
  process.exit(0);
}

await (flags.phone === undefined
  ? main()
  : phone(flags.phone, flags.mode as Mode, Number(flags["radio-pid"])));

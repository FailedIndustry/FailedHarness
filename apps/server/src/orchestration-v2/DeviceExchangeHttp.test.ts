import {
  type AuthEnvironmentScope,
  AuthSessionId,
  CommandId,
  type DeviceBriefWaiting,
  type DeviceExchangeInput,
  DeviceExchangeResult,
  type DeviceLaunch,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EventId,
  MessageId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2AppThread,
  OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import {
  DEVICE_REQUEST_MAX_AGE_MS,
  DEVICE_REQUEST_RANDOM_BYTES,
  deviceRequestNonce,
  openDeviceReply,
  sealDeviceRequest,
} from "@t3tools/shared/devicePacket";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as NodeZlib from "node:zlib";

import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { describeWaitingRequest, DEVICE_BRIEF_MAX_BYTES, fitDeviceBrief } from "./DeviceBrief.ts";
import * as DeviceExchange from "./DeviceExchange.ts";
import * as DeviceExchangeHttp from "./DeviceExchangeHttp.ts";
import * as DevicePacketHttp from "./DevicePacketHttp.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

class ExchangeTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.deviceExchange,
) {}

const now = DateTime.makeUnsafe("2026-12-30T00:00:00.000Z");
const threadId = ThreadId.make("thread-1");
const requestId = RuntimeRequestId.make("request-1");
const thread = Schema.decodeSync(OrchestrationV2AppThread)({
  id: threadId,
  projectId: "project-1",
  title: "Pick a database",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});
const request = Schema.decodeSync(OrchestrationV2RuntimeRequest)({
  id: requestId,
  nodeId: "node-1",
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: { type: "message" },
  createdAt: now,
  resolvedAt: null,
});
const itemBase = {
  id: "item-1",
  threadId,
  runId: null,
  nodeId: "node-1",
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "waiting",
  title: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
};
const decodeItem = Schema.decodeUnknownSync(OrchestrationV2TurnItem);
const question = {
  id: "database",
  header: "Database",
  question: "Which database should I use?",
  options: [
    { label: "SQLite", description: "One file", value: "sqlite" },
    { label: "Postgres", description: "A server" },
  ],
};
const questionItem = decodeItem({
  ...itemBase,
  type: "user_input_request",
  requestId,
  questions: [question],
  responseMode: "message",
});

const decodeResult = Schema.decodeUnknownEffect(Schema.toCodecJson(DeviceExchangeResult));

const SESSION = "0f8a2c54-9d1e-4b7a-8c3d-5e6f70819203";
const KEY = new Uint8Array(32).fill(5);

const serveBoth = Effect.fnUntraced(function* (scopes: ReadonlyArray<AuthEnvironmentScope>) {
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "device-exchange" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { runEffectWorker: false },
  );
  const services = yield* Layer.build(
    Layer.mergeAll(
      runtime,
      ThreadManagementService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(runtime, CommandReceiptStore.layer, ServerSettings.layerTest({})),
        ),
      ),
    ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  );
  yield* Context.get(services, EventSinkV2).write({
    events: [
      {
        id: EventId.make("thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
      {
        id: EventId.make("request"),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: request,
      },
      {
        id: EventId.make("item"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: questionItem,
      },
    ],
  });
  const routes = Layer.mergeAll(
    HttpApiBuilder.layer(ExchangeTestApi).pipe(Layer.provide(DeviceExchangeHttp.layer)),
    DevicePacketHttp.layer.pipe(
      Layer.provide(
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3_session",
          legacyCookieName: undefined,
          devicePacketAccess: (id) =>
            Effect.succeed(id === SESSION ? Option.some({ key: KEY, scopes }) : Option.none()),
        }),
      ),
    ),
  ).pipe(
    Layer.provide(
      Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
        Effect.provideService(effect, EnvironmentAuthenticatedPrincipal, {
          sessionId: AuthSessionId.make("phone"),
          subject: "phone",
          method: "bearer-access-token",
          scopes: new Set(scopes),
        }),
      ),
    ),
    Layer.provide(
      Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({ enqueueCommand: (effect) => effect }),
    ),
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(DocumentText.DocumentText)({})),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "device-exchange" })),
    Layer.provide(Layer.succeedContext(services)),
    Layer.provide(HttpPlatform.layer),
    Layer.provide(Etag.layerWeak),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  yield* TestClock.setTime(DateTime.toEpochMillis(now));
  const clock = Context.make(Clock.Clock, yield* Clock.Clock);
  const sendPacket = (packet: Uint8Array) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request("http://localhost/api/device/packet", {
          method: "POST",
          headers: { "content-length": `${packet.length}` },
          body: Uint8Array.from(packet),
        }),
        clock,
      );
      return new Uint8Array(await response.arrayBuffer());
    });
  const exchange = (input: DeviceExchangeInput) =>
    Effect.promise(() =>
      handler(
        new Request("http://localhost/api/device/exchange", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
          },
          body: JSON.stringify(input),
        }),
      ),
    );
  return { exchange, sendPacket };
});
const serve = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  Effect.map(serveBoth(scopes), ({ exchange }) => exchange);

const operator = ["orchestration:read", "orchestration:operate"] as const;
const json = (response: Response) =>
  Effect.promise(() => response.json()).pipe(Effect.flatMap(decodeResult));

it.effect(
  "brings back the open question and applies a decision once, however often it is sent",
  () =>
    Effect.gen(function* () {
      const exchange = yield* serve(operator);
      const first = yield* json(yield* exchange({ decisions: [], brief: {} }));
      expect(first.brief?.waiting).toEqual([
        {
          threadId,
          title: "Pick a database",
          requestId,
          kind: "question",
          text: "Which database should I use?",
          questionId: "database",
          choices: [
            { label: "SQLite", answer: "sqlite" },
            { label: "Postgres", answer: "Postgres" },
          ],
        },
      ]);

      const dismiss = {
        command: {
          type: "thread.user-input.dismiss" as const,
          commandId: CommandId.make("dismiss"),
          threadId,
          requestId,
        },
      };
      const sent = yield* json(yield* exchange({ decisions: [dismiss], brief: {} }));
      expect(sent.results).toEqual([{ commandId: "dismiss", status: "accepted" }]);
      expect(sent.brief?.waiting).toEqual([]);
      // The answer to the first send was lost, so the phone sends it again.
      const again = yield* json(yield* exchange({ decisions: [dismiss] }));
      expect(again.results).toEqual([{ commandId: "dismiss", status: "accepted" }]);

      const late = yield* json(
        yield* exchange({
          decisions: [
            {
              command: {
                type: "runtime-request.respond",
                commandId: CommandId.make("late"),
                threadId,
                requestId,
                answers: { database: "sqlite" },
              },
            },
          ],
        }),
      );
      expect(late.results).toMatchObject([{ commandId: "late", status: "refused" }]);
      expect(late.results[0]?.reason).toBeDefined();
    }).pipe(Effect.scoped),
);

it.effect("refuses to stop a run its owner never saw", () =>
  Effect.gen(function* () {
    const exchange = yield* serve(operator);
    const { results } = yield* json(
      yield* exchange({
        decisions: [
          {
            command: { type: "thread.stop", commandId: CommandId.make("stop"), threadId },
            onlyDuringRun: RunId.make("ended-run"),
          },
        ],
      }),
    );
    expect(results).toEqual([
      { commandId: "stop", status: "refused", reason: "That run had already ended." },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("still reports a Stop as done when its answer was lost and a new run has begun", () =>
  Effect.gen(function* () {
    const exchange = yield* DeviceExchange.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({ latestRunId: RunId.make("new-run") } as OrchestrationV2ThreadShell),
            hasReceipt: (commandId) => Effect.succeed(commandId === "delivered"),
            dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
          }),
          Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
            enqueueCommand: (effect) => effect,
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(DocumentText.DocumentText)({}),
          ServerConfig.layerTest(process.cwd(), { prefix: "device-stop" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    );
    const stop = (commandId: string) => ({
      command: { type: "thread.stop" as const, commandId: CommandId.make(commandId), threadId },
      onlyDuringRun: RunId.make("old-run"),
    });
    const { results } = yield* exchange({ decisions: [stop("delivered"), stop("late")] });
    expect(results).toMatchObject([{ status: "accepted" }, { status: "refused" }]);
  }),
);

it.effect("refuses a decision for a deleted thread, so the device stops sending it", () =>
  Effect.gen(function* () {
    const exchange = yield* serve(operator);
    const { results } = yield* json(
      yield* exchange({
        decisions: [
          {
            command: {
              type: "runtime-request.respond",
              commandId: CommandId.make("late"),
              threadId: ThreadId.make("deleted"),
              requestId,
              decision: "accept",
            },
          },
        ],
      }),
    );
    expect(results).toEqual([
      { commandId: "late", status: "refused", reason: "That thread no longer exists." },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("lets a read-only device read the brief but not decide", () =>
  Effect.gen(function* () {
    const exchange = yield* serve(["orchestration:read"]);
    expect((yield* exchange({ decisions: [], brief: {} })).status).toBe(200);
    const refused = yield* exchange({
      decisions: [
        { command: { type: "thread.stop", commandId: CommandId.make("stop"), threadId } },
      ],
    });
    expect(refused.status).toBe(403);
  }).pipe(Effect.scoped),
);

describe("device packets", () => {
  const sentAt = (offsetMs: number) =>
    deviceRequestNonce(
      new Uint8Array(DEVICE_REQUEST_RANDOM_BYTES).fill(1),
      DateTime.toEpochMillis(now) + offsetMs,
    );
  const nonce = sentAt(0);
  const seal = (body: object, session = { sessionId: SESSION, key: KEY }, sentWith = nonce) =>
    sealDeviceRequest(session, sentWith, {
      protocol: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
      decisions: [],
      ...body,
    })!;
  const dismiss = {
    command: {
      type: "thread.user-input.dismiss",
      commandId: "dismiss",
      threadId,
      requestId,
    },
  };

  it.effect("applies a decision once and brings the brief, in one packet each way", () =>
    Effect.gen(function* () {
      const { sendPacket } = yield* serveBoth(operator);
      const asked = openDeviceReply(KEY, nonce, yield* sendPacket(seal({ brief: {} })));
      expect(asked?.body).toMatchObject({ results: [], brief: { waiting: [{ requestId }] } });
      const packet = seal({ decisions: [dismiss], brief: {} });
      for (const _send of ["first", "resent"]) {
        const reply = yield* sendPacket(packet);
        expect(openDeviceReply(KEY, nonce, reply)?.body).toMatchObject({
          results: ["accepted"],
          brief: { waiting: [] },
        });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("starts a thread, filling in what the phone left out", () =>
    Effect.gen(function* () {
      const launched: Array<unknown> = [];
      const exchange = yield* DeviceExchange.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
              enqueueCommand: (effect) => effect,
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              checkWorktreeBase: () => Effect.void,
              launch: (input) =>
                Effect.sync(() => {
                  launched.push(input);
                  return {} as ThreadLaunchService.ThreadLaunchResult;
                }),
            }),
            Layer.mock(DocumentText.DocumentText)({}),
            ServerConfig.layerTest(process.cwd(), { prefix: "device-launch" }).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        ),
      );
      const command: DeviceLaunch = {
        type: "thread.launch",
        commandId: CommandId.make("launch"),
        threadId: ThreadId.make("new"),
        messageId: MessageId.make("first"),
        projectId: ProjectId.make("project"),
        text: "Tidy the\nsettings page",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      };
      expect((yield* exchange({ decisions: [{ command }] })).results).toEqual([
        { commandId: "launch", status: "accepted" },
      ]);
      expect(launched).toMatchObject([
        {
          commandId: "launch",
          threadId: "new",
          title: "Tidy the settings page",
          generateTitle: true,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: { messageId: "first", text: "Tidy the\nsettings page", attachments: [] },
          createdBy: "user",
          creationSource: "mobile",
        },
      ]);
    }),
  );

  it.effect("signs a provider out only for a device that may manage providers", () =>
    Effect.gen(function* () {
      const { sendPacket } = yield* serveBoth(operator);
      const logout = {
        type: "message.dispatch",
        commandId: "logout",
        threadId,
        messageId: "logout",
        text: " /logout ",
      };
      expect(yield* sendPacket(seal({ decisions: [{ command: logout }] }))).toHaveLength(0);
      expect(
        yield* sendPacket(seal({ decisions: [{ command: { ...logout, text: "log out" } }] })),
      ).not.toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    [undefined, { dispatchMode: { type: "start_immediately" } }],
    ["steer", { dispatchMode: { type: "start_immediately" }, deliveryIntent: "steer" }],
    ["queue", { dispatchMode: { type: "queue_after_active" } }],
  ] as const)("fills in what a message sent as %s left out", ([mode, expected]) =>
    Effect.gen(function* () {
      const dispatched: Array<unknown> = [];
      const exchange = yield* DeviceExchange.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed({} as OrchestrationV2ThreadShell),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command);
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
            Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
              enqueueCommand: (effect) => effect,
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(DocumentText.DocumentText)({}),
            ServerConfig.layerTest(process.cwd(), { prefix: "device-message" }).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        ),
      );
      const message = {
        type: "message.dispatch" as const,
        commandId: CommandId.make("send"),
        threadId,
        messageId: MessageId.make("message"),
        text: "Use the second one.",
      };
      const { results } = yield* exchange({
        decisions: [{ command: { ...message, ...(mode === undefined ? {} : { mode }) } }],
      });
      expect(results).toEqual([{ commandId: "send", status: "accepted" }]);
      expect(dispatched).toMatchObject([
        { ...message, createdBy: "user", creationSource: "mobile", attachments: [], ...expected },
      ]);
      expect(dispatched[0]).not.toHaveProperty("mode");
    }).pipe(Effect.scoped),
  );

  it.effect("ignores a packet someone held back, or one from a clock far ahead", () =>
    Effect.gen(function* () {
      const { sendPacket } = yield* serveBoth(operator);
      const session = { sessionId: SESSION, key: KEY };
      const send = (offsetMs: number) => sendPacket(seal({ brief: {} }, session, sentAt(offsetMs)));
      const margin = 60_000;
      for (const side of [-1, 1]) {
        expect(yield* send(side * (DEVICE_REQUEST_MAX_AGE_MS + margin))).toHaveLength(0);
        expect(yield* send(side * (DEVICE_REQUEST_MAX_AGE_MS - margin))).not.toHaveLength(0);
      }
      yield* sendPacket(
        seal({ decisions: [dismiss] }, session, sentAt(-DEVICE_REQUEST_MAX_AGE_MS - margin)),
      );
      const reply = yield* sendPacket(seal({ brief: {} }));
      expect(openDeviceReply(KEY, nonce, reply)?.body).toMatchObject({
        brief: { waiting: [{ requestId }] },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("answers a phone's resends but not someone replaying its packet all day", () =>
    Effect.gen(function* () {
      const { sendPacket } = yield* serveBoth(operator);
      const packet = seal({ brief: {} });
      const answers: Array<number> = [];
      for (let index = 0; index < 20; index += 1) answers.push((yield* sendPacket(packet)).length);
      expect(answers.slice(0, 5)).not.toContain(0);
      expect(answers.filter((length) => length > 0)).toHaveLength(8);
      const next = seal({ brief: {} }, { sessionId: SESSION, key: KEY }, sentAt(5_000));
      expect(yield* sendPacket(next)).not.toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("says nothing to a stranger, an unknown session or a device without the scope", () =>
    Effect.gen(function* () {
      const { sendPacket } = yield* serveBoth(["orchestration:read"]);
      const packets = [
        new Uint8Array(100).fill(1),
        seal({}, { sessionId: SESSION, key: new Uint8Array(32) }),
        seal({}, { sessionId: SESSION.replace("0", "1"), key: KEY }),
        seal({ decisions: [dismiss] }),
        seal({ protocol: "0" }),
      ];
      for (const packet of packets) expect((yield* sendPacket(packet)).length).toBe(0);
      expect((yield* sendPacket(seal({ brief: {} }))).length).toBeGreaterThan(0);
    }).pipe(Effect.scoped),
  );
});

describe("fitDeviceBrief", () => {
  // Words from a fixed generator, so the text compresses like prose and not like repetition.
  const prose = (seed: number, length: number) => {
    let state = seed;
    let text = "";
    while (text.length < length) {
      state = (state * 48_271) % 2_147_483_647;
      text += `${state.toString(36)} `;
    }
    return text.slice(0, length);
  };
  const waiting = (index: number, length: number): DeviceBriefWaiting => ({
    threadId: ThreadId.make(`thread-${index}`),
    title: `Thread ${index}`,
    requestId: RuntimeRequestId.make(`request-${index}`),
    kind: "approval",
    text: prose(index + 1, length),
    choices: [
      { label: "Allow once", decision: "accept" },
      { label: "Decline", decision: "decline" },
    ],
  });
  const finished = (index: number) => ({
    threadId: ThreadId.make(`done-${index}`),
    title: `Done ${index}`,
    text: prose(index + 100, 200),
  });
  const bytes = (value: unknown) => NodeZlib.gzipSync(JSON.stringify(value)).byteLength;

  it.each([
    [0, 0, 0],
    [1, 40, 0],
    [1, 20_000, 3],
    [30, 500, 30],
    [3, 100, 40],
  ])(
    "keeps %i requests of %i characters and %i finished threads in one packet",
    (count, length, done) => {
      const brief = fitDeviceBrief("2026-12-30T00:00:00.000Z", {
        waiting: Array.from({ length: count }, (_, index) => waiting(index, length)),
        finished: Array.from({ length: done }, (_, index) => finished(index)),
      });
      expect(bytes(brief)).toBeLessThanOrEqual(DEVICE_BRIEF_MAX_BYTES);
      expect(brief.waiting.length + brief.finished.length + (brief.more ?? 0)).toBe(count + done);
      if (count > 0) expect(brief.waiting.length).toBeGreaterThan(0);
    },
  );

  it("offers no choices for a text it had to cut", () => {
    const [short] = fitDeviceBrief("t", { waiting: [waiting(0, 100)], finished: [] }).waiting;
    const [long] = fitDeviceBrief("t", { waiting: [waiting(0, 5_000)], finished: [] }).waiting;
    expect(short?.choices).toHaveLength(2);
    expect(long?.text.endsWith("…")).toBe(true);
    expect(long?.choices).toBeUndefined();
  });
});

describe("describeWaitingRequest", () => {
  it.each([
    ["several questions", { questions: [question, { ...question, id: "second" }] }],
    ["a choice of several answers", { questions: [{ ...question, multiSelect: true }] }],
    ["a question without options", { questions: [{ ...question, options: [] }] }],
  ])("leaves %s to the app", (_name, fields) => {
    const item = decodeItem({ ...itemBase, type: "user_input_request", requestId, ...fields });
    expect(describeWaitingRequest(thread, request, item).choices).toBeUndefined();
  });

  it("leaves an approval with a warning to the app", () => {
    const approval = (options: ReadonlyArray<object>) =>
      describeWaitingRequest(
        thread,
        { ...request, kind: "command" },
        decodeItem({
          ...itemBase,
          type: "approval_request",
          requestId,
          requestKind: "command",
          prompt: "rm -rf build",
          options,
        }),
      );
    const allow = { decision: "accept", label: "Allow once" };
    expect(approval([allow]).choices).toEqual([allow]);
    expect(approval([{ ...allow, warning: "Deletes files" }]).choices).toBeUndefined();
  });
});

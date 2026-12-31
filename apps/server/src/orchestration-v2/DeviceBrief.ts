import {
  type DeviceBrief,
  type DeviceBriefChoice,
  type DeviceBriefFinished,
  type DeviceBriefWaiting,
  isListedThreadLineage,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeZlib from "node:zlib";

import * as ThreadManagementService from "./ThreadManagementService.ts";

/**
 * Bytes of the compressed body. Tunnels leave about 1,200 bytes for data in a packet, and the
 * response headers and TLS record share it.
 */
export const DEVICE_BRIEF_MAX_BYTES = 1_000;

const TEXT_STEPS = [600, 300, 140, 60] as const;
const MAX_ENTRIES = 12;

export interface DeviceBriefCandidates {
  readonly waiting: ReadonlyArray<DeviceBriefWaiting>;
  readonly finished: ReadonlyArray<DeviceBriefFinished>;
}

const cutText = (text: string, limit: number) => {
  const points = [...text];
  return points.length <= limit ? text : `${points.slice(0, limit).join("").trimEnd()}…`;
};

const compressedBytes = (brief: DeviceBrief) => NodeZlib.gzipSync(JSON.stringify(brief)).byteLength;

/** Fills one packet: what waits for its owner first, then what finished, each as long as fits. */
export function fitDeviceBrief(asOf: string, candidates: DeviceBriefCandidates): DeviceBrief {
  const total = candidates.waiting.length + candidates.finished.length;
  let brief: DeviceBrief = { asOf, waiting: [], finished: [] };
  let entries = 0;
  const withMore = (next: DeviceBrief): DeviceBrief => {
    const { more: _more, ...rest } = next;
    const left = total - entries - 1;
    return left > 0 ? { ...rest, more: left } : rest;
  };
  const place = <T extends { readonly title: string; readonly text: string }>(
    entry: T,
    shorten: (entry: T, text: string) => T,
    add: (brief: DeviceBrief, entry: T) => DeviceBrief,
  ) => {
    if (entries === MAX_ENTRIES) return;
    for (const limit of TEXT_STEPS) {
      const text = cutText(entry.text, limit);
      const shown = text === entry.text ? entry : shorten(entry, text);
      const next = withMore(add(brief, { ...shown, title: cutText(entry.title, 80) }));
      if (compressedBytes(next) <= DEVICE_BRIEF_MAX_BYTES) {
        brief = next;
        entries += 1;
        return;
      }
    }
  };
  for (const waiting of candidates.waiting) {
    place(
      waiting,
      ({ choices: _choices, questionId: _questionId, ...entry }, text) => ({ ...entry, text }),
      (current, entry) => ({ ...current, waiting: [...current.waiting, entry] }),
    );
  }
  for (const finished of candidates.finished) {
    place(
      finished,
      (entry, text) => ({ ...entry, text }),
      (current, entry) => ({ ...current, finished: [...current.finished, entry] }),
    );
  }
  return entries === total ? brief : { ...brief, more: total - entries };
}

const DEFAULT_APPROVAL_CHOICES: ReadonlyArray<DeviceBriefChoice> = [
  { label: "Allow once", decision: "accept" },
  { label: "Decline", decision: "decline" },
];

/** What a request asks, and the choices that answer it when one tap can. */
export function describeWaitingRequest(
  thread: Pick<OrchestrationV2ThreadShell, "id" | "title">,
  request: OrchestrationV2RuntimeRequest,
  item: OrchestrationV2TurnItem | undefined,
): DeviceBriefWaiting {
  const base = { threadId: thread.id, title: thread.title, requestId: request.id };
  const answerable = request.responseCapability.type !== "not_resumable";
  if (item?.type === "user_input_request") {
    const [question] = item.questions;
    const single = item.questions.length === 1 && question !== undefined;
    const choices =
      answerable && single && question.multiSelect !== true
        ? question.options.map((option) => ({
            label: option.label,
            answer: option.value ?? option.label,
          }))
        : [];
    return {
      ...base,
      kind: "question",
      text: item.questions.map((entry) => entry.question).join("\n"),
      ...(choices.length > 0 && question !== undefined ? { questionId: question.id, choices } : {}),
    };
  }
  if (item?.type === "approval_request") {
    // Its warnings and hook names need the app's card.
    const needsCard =
      item.pushHooks !== undefined ||
      item.fullAccessOverride !== undefined ||
      item.options?.some((option) => option.warning !== undefined) === true;
    return {
      ...base,
      kind: "approval",
      text: [item.prompt ?? item.appName ?? item.requestKind, item.reason]
        .filter((part) => part !== undefined && part !== "")
        .join("\n"),
      ...(answerable && item.prompt && !needsCard
        ? {
            choices:
              item.options?.map(({ decision, label }) => ({ decision, label })) ??
              DEFAULT_APPROVAL_CHOICES,
          }
        : {}),
    };
  }
  return { ...base, kind: request.kind === "user_input" ? "question" : "approval", text: "" };
}

/** Reads the current state, so however much happened while a device was away it costs one packet. */
export const loadDeviceBrief = Effect.fn("DeviceBrief.load")(function* (options: {
  readonly finishedSince?: string | undefined;
}) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const now = yield* DateTime.now;
  const index = yield* threads.listActiveShellIndex();
  const threadIds = index
    .filter((entry) => entry.mayBeLive || entry.settledOverride !== "settled")
    .map((entry) => entry.id);
  const shells =
    threadIds.length === 0 ? [] : (yield* threads.getShellSnapshot({ threadIds })).threads;

  const waiting = yield* Effect.forEach(
    shells
      .flatMap((thread) =>
        thread.pendingRuntimeRequest === null
          ? []
          : [{ thread, pending: thread.pendingRuntimeRequest }],
      )
      .toSorted(
        (a, b) =>
          Number(a.pending.blocking === false) - Number(b.pending.blocking === false) ||
          DateTime.toEpochMillis(a.pending.createdAt) - DateTime.toEpochMillis(b.pending.createdAt),
      ),
    Effect.fnUntraced(function* ({ thread, pending }) {
      const { runtimeRequests, turnItems } = yield* threads.getThreadRecords(
        thread.id,
        ["runtimeRequests", "turnItems"],
        { runtimeRequestStatuses: ["pending"], turnItemRequestIds: [pending.id] },
      );
      const request = runtimeRequests.find((candidate) => candidate.id === pending.id);
      if (request === undefined) return [];
      return [
        pending.userOnly === true
          ? {
              threadId: thread.id,
              title: thread.title,
              requestId: pending.id,
              kind: "question" as const,
              text: "",
            }
          : describeWaitingRequest(
              thread,
              request,
              turnItems.findLast(
                (item) => "requestId" in item && String(item.requestId) === pending.id,
              ),
            ),
      ];
    }),
  );

  const since =
    options.finishedSince === undefined ? Number.NaN : Date.parse(options.finishedSince);
  const finished = shells
    .flatMap((thread) => {
      const completedAt = thread.latestRunCompletedAt;
      if (completedAt == null || !isListedThreadLineage(thread.lineage)) return [];
      if (thread.status !== "completed" && thread.status !== "failed") return [];
      const at = DateTime.toEpochMillis(completedAt);
      return at > since ? [{ thread, at }] : [];
    })
    .toSorted((a, b) => b.at - a.at)
    .map(({ thread }): DeviceBriefFinished => ({
      threadId: thread.id,
      title: thread.title,
      ...(thread.status === "failed" ? { failed: true as const } : {}),
      text:
        thread.status === "failed"
          ? (thread.lastError ?? "")
          : thread.latestVisibleMessage?.role === "assistant"
            ? thread.latestVisibleMessage.text
            : "",
    }));

  return fitDeviceBrief(DateTime.formatIso(now), { waiting: waiting.flat(), finished });
});

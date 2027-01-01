import {
  EventId,
  OrchestrationV2ProjectionRecordField,
  type OrchestrationV2GetThreadProjectionInput,
  type CheckpointId,
  type MessageId,
  type NodeId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  dedupeSubagentBodies,
  dedupeTurnItemBodies,
} from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Equal from "effect/Equal";
import { MCP_APP_OUTPUT_KEY, readMcpAppReference } from "@t3tools/shared/mcpApp";
import {
  commandIndicatesFailure,
  compactDynamicToolOutput,
  omitToolOutputImageData,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";

// A checkpoint over vendored or generated trees can list 15k+ files; the card needs a prefix.
const MAX_WIRE_CHECKPOINT_FILES = 200;
const MAX_DETAIL_STRING_BYTES = 32_768;
const MAX_DYNAMIC_VALUE_BYTES = 16_384;
const MAX_ON_DEMAND_BYTES = 256 * 1024;
const TRUNCATION_MARKER = "\n… output truncated for transport";
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, "utf8");

function truncateDetail(
  value: string | undefined,
  maxBytes = MAX_DETAIL_STRING_BYTES,
): string | undefined {
  if (
    value === undefined ||
    (value.length <= maxBytes && Buffer.byteLength(value, "utf8") <= maxBytes)
  ) {
    return value;
  }
  // The marker counts toward the cap, so projecting truncated text again leaves it unchanged.
  const budget = maxBytes - TRUNCATION_MARKER_BYTES;
  // UTF-8 needs at least one byte per UTF-16 unit; encode only a potentially fitting prefix.
  const prefix = Buffer.from(value.slice(0, budget), "utf8")
    .subarray(0, budget)
    .toString("utf8")
    .replace(/\uFFFD$/u, "");
  return `${prefix}${TRUNCATION_MARKER}`;
}

/** Bound stored diffs to the client wire limit to avoid retaining invisible data in SQLite and heap. */
export function boundFileChangeForStorage(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "file_change") return item;
  const { diffStr, oldStr, newStr } = item;
  const bounded = {
    ...item,
    ...(diffStr === undefined ? {} : { diffStr: truncateDetail(diffStr) }),
    ...(oldStr === undefined ? {} : { oldStr: truncateDetail(oldStr) }),
    ...(newStr === undefined ? {} : { newStr: truncateDetail(newStr) }),
  };
  return bounded.diffStr === diffStr && bounded.oldStr === oldStr && bounded.newStr === newStr
    ? item
    : bounded;
}

function summarizeDynamicValue(value: unknown): unknown {
  let serialized: string;
  try {
    if (typeof value === "string" && value.length > MAX_DYNAMIC_VALUE_BYTES) {
      serialized = value;
    } else {
      const json = JSON.stringify(value) ?? String(value);
      if (Buffer.byteLength(json, "utf8") <= MAX_DYNAMIC_VALUE_BYTES) {
        return value;
      }
      serialized = typeof value === "string" ? value : json;
    }
  } catch {
    serialized = "Unserializable tool output";
  }

  // Splitting and normalizing every line can allocate far more than the input.
  const start = /\S/u.exec(serialized)?.index;
  let firstLine = start === undefined ? "Large tool output" : "";
  let pendingSpace = false;
  for (let index = start ?? serialized.length; index < serialized.length; index += 1) {
    const character = serialized[index]!;
    if (character === "\n") break;
    if (/\s/u.test(character)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace) firstLine += " ";
    firstLine += character;
    pendingSpace = false;
    if (firstLine.length > 160) break;
  }
  const last = firstLine.charCodeAt(158);
  const end = last >= 0xd800 && last <= 0xdbff ? 158 : 159;
  return {
    summary: firstLine.length <= 160 ? firstLine : `${firstLine.slice(0, end).trimEnd()}…`,
    truncated: true,
  };
}

type CheckpointFiles = Pick<OrchestrationV2Checkpoint, "files" | "filesTotal">;

function checkpointTotals(value: CheckpointFiles) {
  if (value.filesTotal) return value.filesTotal;
  let additions = 0;
  let deletions = 0;
  for (const file of value.files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { count: value.files.length, additions, deletions };
}

// Same input, same output object: snapshot compaction relies on shared item identity.
const cappedCheckpointFiles = new WeakMap<object, object>();

function capCheckpointFiles<T extends CheckpointFiles>(value: T): T {
  if (value.files.length <= MAX_WIRE_CHECKPOINT_FILES || value.filesTotal !== undefined) {
    return value;
  }
  const cached = cappedCheckpointFiles.get(value);
  if (cached !== undefined) return cached as T;
  const capped = {
    ...value,
    files: value.files.slice(0, MAX_WIRE_CHECKPOINT_FILES),
    filesTotal: checkpointTotals(value),
  };
  cappedCheckpointFiles.set(value, capped);
  return capped;
}

/** Idempotent; bounded snapshots that skip `projectThreadProjectionForWire` still need it. */
export function capProjectionCheckpointFilesForWire(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const checkpoints = projection.checkpoints.map(capCheckpointFiles);
  const turnItems = projection.turnItems.map(capCheckpointItemFiles);
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    const item = capCheckpointItemFiles(row.item);
    return item === row.item ? row : { ...row, item };
  });
  const unchanged = (next: ReadonlyArray<unknown>, previous: ReadonlyArray<unknown>) =>
    next.every((value, index) => value === previous[index]);
  return unchanged(checkpoints, projection.checkpoints) &&
    unchanged(turnItems, projection.turnItems) &&
    unchanged(visibleTurnItems, projection.visibleTurnItems)
    ? projection
    : { ...projection, checkpoints, turnItems, visibleTurnItems };
}

function capCheckpointItemFiles(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  return item.type === "checkpoint" ? capCheckpointFiles(item) : item;
}

type BodyOptions = {
  readonly compactItemBodies?: boolean;
  readonly deferDetails?: DetailPreviews | undefined;
};

/** `settled` leaves reasoning whole while it streams, for a reader following it live. */
export type DetailPreviews = "settled" | "all";

export function projectTurnItemForWire(
  item: OrchestrationV2TurnItem,
  options?: BodyOptions,
): OrchestrationV2TurnItem {
  const projected = projectItem(item);
  if (options?.compactItemBodies) return compactItem(projected);
  return options?.deferDetails ? previewItem(projected, options.deferDetails) : projected;
}

function projectItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "checkpoint":
      return capCheckpointFiles(item);
    case "handoff": {
      const { summary: _summary, ...projected } = item;
      return projected;
    }
    case "command_execution": {
      const { output, ...projected } = item;
      // A successful search can print "ENOENT" or "exit code 2", so output text
      // decides only when the provider reported no exit code.
      const failed = commandIndicatesFailure(item);
      return {
        ...projected,
        ...(failed ? { outputIndicatesFailure: true } : {}),
        ...(output?.trim() ? { outputOmitted: true } : {}),
      };
    }
    case "file_change": {
      const { diffStr, oldStr: _old, newStr: _new, ...projected } = item;
      return item.status === "failed" && diffStr?.trim()
        ? { ...projected, diffStr: truncateDetail(diffStr) }
        : projected;
    }
    case "subagent":
      return {
        ...item,
        prompt: truncateDetail(item.prompt) ?? "",
        progress: truncateDetail(item.progress),
        result: item.result === null ? null : (truncateDetail(item.result) ?? null),
      };
    case "dynamic_tool": {
      const { output: rawOutput, ...projected } = item;
      const output = compactDynamicToolOutput(rawOutput);
      return {
        ...projected,
        input: summarizeDynamicValue(item.input),
        ...(output === undefined ? {} : { output }),
        ...(hasDynamicValue(rawOutput) ? { outputOmitted: true } : {}),
      };
    }
    default:
      return item;
  }
}

function hasDynamicValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return typeof value !== "object" || Object.keys(value).length > 0;
}

function boundDynamicValue(value: unknown): unknown {
  if (value === undefined) return value;
  if (typeof value === "string") return truncateDetail(value, MAX_ON_DEMAND_BYTES);
  let json: string;
  try {
    json = JSON.stringify(value) ?? String(value);
  } catch {
    return "Unserializable tool value";
  }
  return Buffer.byteLength(json, "utf8") <= MAX_ON_DEMAND_BYTES
    ? value
    : truncateDetail(json, MAX_ON_DEMAND_BYTES);
}

/** Preserve ordered image markers in truncated output so clients can load images by index. */
function boundToolResult(output: unknown): unknown {
  const omitted = omitToolOutputImageData(output);
  const bounded = boundDynamicValue(omitted);
  if (typeof bounded !== "string" || typeof omitted === "string") return bounded;
  const images = toolOutputImages(omitted);
  return images.length === 0
    ? bounded
    : [
        { type: "text", text: bounded },
        ...images.map((image) => ({ type: "image", mimeType: image.mimeType })),
      ];
}

function boundToolOutput(output: unknown): unknown {
  if (typeof output !== "object" || output === null || !("result" in output)) {
    return boundToolResult(output);
  }
  const app =
    MCP_APP_OUTPUT_KEY in output ? readMcpAppReference(output[MCP_APP_OUTPUT_KEY]) : undefined;
  if (app === undefined) return boundToolResult(output);
  // The app receives this result, so its image data stays unless it is too large to send.
  const fits = boundDynamicValue(output.result) === output.result;
  return {
    [MCP_APP_OUTPUT_KEY]: app,
    result: fits ? output.result : boundToolResult(output.result),
  };
}

export function projectTurnItemForDetail(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution":
      return {
        ...item,
        input: truncateDetail(item.input, MAX_ON_DEMAND_BYTES) ?? "",
        output: truncateDetail(item.output, MAX_ON_DEMAND_BYTES),
      };
    case "dynamic_tool":
      return {
        ...item,
        input: boundDynamicValue(item.input),
        output: boundToolOutput(item.output),
      };
    case "subagent":
      return {
        ...item,
        prompt: truncateDetail(item.prompt, MAX_ON_DEMAND_BYTES) ?? "",
        progress: truncateDetail(item.progress, MAX_ON_DEMAND_BYTES),
        result:
          item.result === null ? null : (truncateDetail(item.result, MAX_ON_DEMAND_BYTES) ?? null),
      };
    case "file_change":
      return {
        ...projectTurnItemForWire(item),
        ...(item.diffStr === undefined
          ? {}
          : { diffStr: truncateDetail(item.diffStr, MAX_ON_DEMAND_BYTES) }),
        ...(!item.diffStr?.trim() && item.oldStr !== undefined
          ? { oldStr: truncateDetail(item.oldStr, MAX_ON_DEMAND_BYTES) }
          : {}),
        ...(!item.diffStr?.trim() && item.newStr !== undefined
          ? { newStr: truncateDetail(item.newStr, MAX_ON_DEMAND_BYTES) }
          : {}),
      };
    case "handoff":
      return projectTurnItemForWire(item);
    default:
      return item;
  }
}

export function projectContextHandoffForWire(
  handoff: OrchestrationV2ContextHandoff,
): OrchestrationV2ContextHandoff {
  const { history: _history, delivery: _delivery, ...projected } = handoff;
  return { ...projected, summaryText: "" };
}

export function projectThreadProjectionForWire(
  projection: OrchestrationV2ThreadProjection,
  options?: BodyOptions,
): OrchestrationV2ThreadProjection {
  const projectedById = new Map<string, OrchestrationV2TurnItem>();
  const project = (item: OrchestrationV2TurnItem) => {
    const key = `${item.threadId}:${item.id}`;
    const existing = projectedById.get(key);
    if (existing !== undefined) return existing;
    const projected = projectTurnItemForWire(item, options);
    projectedById.set(key, projected);
    return projected;
  };
  return {
    ...projection,
    checkpoints: projection.checkpoints.map(capCheckpointFiles),
    subagents: options?.compactItemBodies
      ? projection.subagents.map(compactSubagent)
      : projection.subagents,
    contextHandoffs: projection.contextHandoffs.map(projectContextHandoffForWire),
    turnItems: projection.turnItems.map(project),
    visibleTurnItems: projection.visibleTurnItems.map((row) => ({
      ...row,
      item: project(row.item),
    })),
  };
}

/** Keep the same bounded read for metadata lookups, including calls that request transcript fields. */
export function requestedProjectionFields(
  projection: OrchestrationV2ThreadProjection,
  input: OrchestrationV2GetThreadProjectionInput,
): OrchestrationV2ThreadProjection {
  if (input.fields === undefined) return projection;
  const requested = new Set(input.fields);
  const reply = { ...projection, visibleTurnItems: [] };
  for (const field of OrchestrationV2ProjectionRecordField.literals) {
    if (!requested.has(field)) reply[field] = [];
  }
  if (input.subagentId !== undefined) {
    reply.subagents = reply.subagents.filter((agent) => agent.id === input.subagentId);
  }
  if (input.omitCheckpointFiles) {
    reply.checkpoints = reply.checkpoints.map((checkpoint) => ({
      ...checkpoint,
      files: [],
      filesTotal: checkpointTotals(checkpoint),
    }));
    reply.turnItems = reply.turnItems.map(omitCheckpointFiles);
  }
  return reply;
}

export function projectDomainEventForWire(
  event: OrchestrationV2DomainEvent,
): OrchestrationV2DomainEvent {
  return event.type === "turn-item.updated"
    ? { ...event, payload: projectTurnItemForWire(event.payload) }
    : event.type === "context-handoff.updated"
      ? { ...event, payload: projectContextHandoffForWire(event.payload) }
      : event.type === "checkpoint.captured"
        ? { ...event, payload: capCheckpointFiles(event.payload) }
        : event;
}

// Keyed on the stored event PubSub hands every subscriber, so all of them share one projection
// and LiveStreamBudget sizes it once. Consumers must not mutate the shared result.
const projectedStoredEvents = new WeakMap<OrchestrationV2StoredEvent, OrchestrationV2StoredEvent>();

export function projectStoredEventForWire(
  stored: OrchestrationV2StoredEvent,
): OrchestrationV2StoredEvent {
  const cached = projectedStoredEvents.get(stored);
  if (cached !== undefined) return cached;
  const event = projectDomainEventForWire(stored.event);
  if (event === stored.event) return stored;
  const projected = { ...stored, event };
  projectedStoredEvents.set(stored, projected);
  return projected;
}

type ThreadStreamEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;

const threadStreamEvents = new WeakMap<OrchestrationV2StoredEvent, ThreadStreamEvent>();

/**
 * For an event already projected for the wire; subscribers share the item and its cached size.
 * Clients tell events apart by sequence. The stored id repeats it in hundreds of random characters,
 * which no compression removes.
 */
export function threadStreamEventItem(stored: OrchestrationV2StoredEvent): ThreadStreamEvent {
  const cached = threadStreamEvents.get(stored);
  if (cached !== undefined) return cached;
  const item = {
    kind: "event" as const,
    sequence: stored.sequence,
    event: { ...stored.event, id: EventId.make(String(stored.sequence)) },
  };
  threadStreamEvents.set(stored, item);
  return item;
}

const DETAIL_PREVIEW_CHARS = 240;
// A row's title is often the command after a long `cd … &&`, which a shorter cut would lose.
const COMMAND_PREVIEW_CHARS = 480;

function previewText(
  text: string,
  maxChars = DETAIL_PREVIEW_CHARS * 2,
  chars = DETAIL_PREVIEW_CHARS,
) {
  if (text.length <= maxChars) return text;
  const last = text.charCodeAt(chars - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? chars - 1 : chars)}…`;
}

/** Clients unwrap `sh -lc "…"` for display, which needs its closing quote. */
function previewCommand(command: string): string {
  const preview = previewText(command, COMMAND_PREVIEW_CHARS, COMMAND_PREVIEW_CHARS);
  const quote = /["']\s*$/u.exec(command)?.[0].trim();
  return preview === command || quote === undefined ? preview : `${preview}${quote}`;
}

function previewValue(value: unknown): unknown {
  if (typeof value === "string") return previewText(value);
  if (Array.isArray(value)) {
    const items = value.map(previewValue);
    return items.every((item, index) => item === value[index]) ? value : items;
  }
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value);
  const previews = entries.map(([key, item]) => [key, previewValue(item)] as const);
  return previews.every(([, item], index) => item === entries[index]![1])
    ? value
    : Object.fromEntries(previews);
}

function previewItem(
  item: OrchestrationV2TurnItem,
  previews: DetailPreviews,
): OrchestrationV2TurnItem {
  switch (item.type) {
    case "reasoning": {
      if (item.streaming && previews === "settled") return item;
      const text = previewText(item.text);
      return text === item.text ? item : { ...item, text, detailOmitted: true };
    }
    case "command_execution": {
      const input = previewCommand(item.input);
      return input === item.input ? item : { ...item, input, detailOmitted: true };
    }
    case "dynamic_tool": {
      const input = previewValue(item.input);
      return input === item.input ? item : { ...item, input, detailOmitted: true };
    }
    default:
      return item;
  }
}

// The shipped client fetches settled subagent and reasoning details by these markers.
// It cannot recover a preview of a command input.
function compactSubagent<
  T extends Pick<OrchestrationV2Subagent, "prompt" | "result"> & { readonly status: string },
>(value: T): T {
  if (value.status !== "completed") return value;
  const prompt = previewText(value.prompt);
  const result = value.result === null ? null : previewText(value.result);
  if (prompt === value.prompt && result === value.result) return value;
  return {
    ...value,
    ...(prompt === value.prompt ? {} : { prompt, promptOmitted: true }),
    ...(result === value.result ? {} : { result, resultOmitted: true }),
  };
}

function omitCheckpointFiles(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  return item.type === "checkpoint" && item.files.length > 0
    ? { ...item, files: [], filesTotal: checkpointTotals(item), filesOmitted: true }
    : item;
}

function compactItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type === "checkpoint") return omitCheckpointFiles(item);
  if (item.type === "subagent") return compactSubagent(item);
  if (item.type !== "reasoning" || item.streaming || item.status !== "completed") return item;
  const text = previewText(item.text);
  return text === item.text ? item : { ...item, text, textOmitted: true };
}

export function previewHistoryPage(
  page: OrchestrationV2ThreadHistoryPage,
): OrchestrationV2ThreadHistoryPage {
  return {
    ...page,
    items: page.items.map((row) => ({ ...row, item: previewItem(row.item, "all") })),
  };
}

export function compactHistoryPage(
  page: OrchestrationV2ThreadHistoryPage,
): OrchestrationV2ThreadHistoryPage {
  return {
    ...page,
    items: page.items.map((row) => ({ ...row, item: compactItem(row.item) })),
    ...(page.subagents ? { subagents: page.subagents.map(compactSubagent) } : {}),
  };
}

export function compactStreamItem(
  item: OrchestrationV2ThreadStreamItem,
): OrchestrationV2ThreadStreamItem {
  if (item.kind !== "event") return item;
  const { event } = item;
  if (event.type === "subagent.updated") {
    const payload = compactSubagent(event.payload);
    return payload === event.payload ? item : { ...item, event: { ...event, payload } };
  }
  if (event.type !== "turn-item.updated") return item;
  const payload = compactItem(event.payload);
  return payload === event.payload ? item : { ...item, event: { ...event, payload } };
}

/** Cuts long tool inputs and reasoning to what a collapsed row shows. */
export function deferItemDetails(
  item: OrchestrationV2ThreadStreamItem,
  previews: DetailPreviews,
): OrchestrationV2ThreadStreamItem {
  if (item.kind !== "event" || item.event.type !== "turn-item.updated") return item;
  const payload = previewItem(item.event.payload, previews);
  return payload === item.event.payload ? item : { ...item, event: { ...item.event, payload } };
}

// The shipped client addresses a streaming record by id and UTF-16 offset. Start each
// subscription with a whole record, even when it resumes from an event cursor.
export function makeTextDeltas() {
  let previous:
    | OrchestrationV2ConversationMessage
    | Extract<OrchestrationV2TurnItem, { type: "reasoning" }>
    | undefined;
  return (item: OrchestrationV2ThreadStreamItem): OrchestrationV2ThreadStreamItem => {
    if (item.kind === "snapshot") {
      previous = item.projection.messages.findLast((message) => message.streaming);
      return item;
    }
    if (item.kind !== "event") return item;
    const { event } = item;
    if (event.type === "thread.deleted") previous = undefined;
    const next =
      event.type === "message.updated"
        ? event.payload
        : event.type === "turn-item.updated" && event.payload.type === "reasoning"
          ? event.payload
          : undefined;
    if (!next) return item;
    const base = previous;
    previous =
      next.streaming && (!("status" in next) || next.status === "running") ? next : undefined;
    if (
      !base ||
      base.id !== next.id ||
      ("status" in next && !next.streaming) ||
      !next.text.startsWith(base.text) ||
      !Equal.equals(
        { ...base, text: next.text, updatedAt: next.updatedAt, streaming: next.streaming },
        next,
      )
    ) {
      return item;
    }
    return {
      kind: "text-delta",
      sequence: item.sequence,
      target: event.type === "message.updated" ? "message" : "turn-item",
      id: next.id,
      offset: base.text.length,
      chunk: next.text.slice(base.text.length),
      occurredAt: event.occurredAt,
      updatedAt: next.updatedAt,
      ...(next.streaming ? {} : { done: true as const }),
    };
  };
}

const LIVE_DEDUPE_MEMORY = 32;

function remember<K, V>(memory: Map<K, V>, key: K, value: V): void {
  memory.delete(key);
  memory.set(key, value);
  if (memory.size > LIVE_DEDUPE_MEMORY) memory.delete(memory.keys().next().value as K);
}

/**
 * One per subscription, after coalescing, so it remembers only records the client received. A
 * record event comes before the turn item that repeats its body, so the item (or a repeated
 * subagent record) ships blank and marked. The other order, or a forgotten record, only costs
 * bytes: the repeat ships whole.
 */
export function makeLiveBodyDeduper(): (
  item: OrchestrationV2ThreadStreamItem,
) => OrchestrationV2ThreadStreamItem {
  const messageText = new Map<MessageId, string>();
  const checkpointFiles = new Map<CheckpointId, OrchestrationV2Checkpoint["files"]>();
  const subagents = new Map<NodeId, Pick<OrchestrationV2Subagent, "prompt" | "result">>();
  const source = {
    messageText: (id: MessageId) => messageText.get(id),
    checkpointFiles: (id: CheckpointId) => checkpointFiles.get(id),
    subagent: (id: NodeId) => subagents.get(id),
  };
  const rememberSubagent = ({ id, prompt, result }: OrchestrationV2Subagent) =>
    remember(subagents, id, { prompt, result });
  return (item) => {
    if (item.kind === "snapshot") {
      // The client now holds exactly these records; their bodies are never blanked.
      const { messages, checkpoints, subagents: records } = item.projection;
      for (const message of messages) remember(messageText, message.id, message.text);
      for (const checkpoint of checkpoints)
        remember(checkpointFiles, checkpoint.id, checkpoint.files);
      for (const subagent of records) rememberSubagent(subagent);
      return item;
    }
    if (item.kind !== "event") return item;
    const { event } = item;
    switch (event.type) {
      case "message.updated":
        remember(messageText, event.payload.id, event.payload.text);
        return item;
      case "checkpoint.captured":
        remember(checkpointFiles, event.payload.id, event.payload.files);
        return item;
      case "subagent.updated": {
        const payload = dedupeSubagentBodies(event.payload, subagents.get(event.payload.id));
        rememberSubagent(event.payload);
        return payload === event.payload ? item : { ...item, event: { ...event, payload } };
      }
      case "turn-item.updated": {
        const payload = dedupeTurnItemBodies(event.payload, source);
        return payload === event.payload ? item : { ...item, event: { ...event, payload } };
      }
      default:
        return item;
    }
  };
}

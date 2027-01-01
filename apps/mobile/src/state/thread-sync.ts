import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { isEnvironmentLinkConstrained } from "@t3tools/client-runtime/environment-link";
import { AsyncResult, type Atom, type AtomRegistry } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { environmentThreads, environmentThreadShells } from "./threads";
import { workspaceConnections } from "./workspace";

/** The sidebar's most recent threads, which are the ones likely to be opened next. */
const SYNCED_THREADS = 20;
/** Lets what the user asked for go first, and lets the link be measured after a connect. */
const START_DELAY_MS = 5_000;
/** A working thread changes constantly; its updates go out together this often. */
const RESYNC_INTERVAL_MS = 60_000;
const LINK_RECHECK_MS = 5_000;
const SYNC_TIMEOUT_MS = 20_000;

interface SyncShell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}

/**
 * Keeps recent threads on the phone while the link is good, so they open and read without one.
 * Each sync resumes from the stored thread and carries only what changed since. Nothing is fetched
 * ahead on a slow link, where it would delay what the user asked for.
 */
export function createThreadSync(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly shellsAtom: Atom.Atom<ReadonlyArray<SyncShell>>;
  readonly environmentsAtom: Atom.Atom<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly connectionState: string }>
  >;
  readonly stateAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, unknown>>;
  readonly isConstrained: (environmentId: EnvironmentId) => boolean;
}): () => void {
  const { registry } = options;
  const synced = new Map<string, { readonly version: string | null; readonly at: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopCurrent: (() => void) | undefined;

  const schedule = (delay: number) => {
    timer ??= setTimeout(() => {
      timer = undefined;
      next();
    }, delay);
  };

  const next = () => {
    if (stopCurrent !== undefined) return;
    const connected = registry
      .get(options.environmentsAtom)
      .filter(({ connectionState }) => connectionState === "connected")
      .map(({ environmentId }) => environmentId);
    const reachable = new Set(connected.filter((id) => !options.isConstrained(id)));
    const now = Date.now();
    // The busy app start alone can make a good link measure as slow, and no event says it recovered.
    let wait = reachable.size < connected.length ? LINK_RECHECK_MS : Number.POSITIVE_INFINITY;
    const recent = registry
      .get(options.shellsAtom)
      .filter((shell) => reachable.has(shell.environmentId) && shell.archivedAt === null)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, SYNCED_THREADS);
    for (const shell of recent) {
      const last = synced.get(`${shell.environmentId}:${shell.id}`);
      if (last?.version === shell.updatedAt) continue;
      const due = last === undefined ? 0 : last.at + RESYNC_INTERVAL_MS - now;
      if (due <= 0) return sync(shell);
      wait = Math.min(wait, due);
    }
    if (Number.isFinite(wait)) schedule(wait);
  };

  const sync = (shell: SyncShell) => {
    const finish = (upToDate: boolean) => {
      if (stopCurrent === undefined) return;
      stopCurrent();
      // A failed one waits its turn too, so it cannot hold up the others.
      synced.set(`${shell.environmentId}:${shell.id}`, {
        version: upToDate ? shell.updatedAt : null,
        at: Date.now(),
      });
      schedule(0);
    };
    const timeout = setTimeout(() => finish(false), SYNC_TIMEOUT_MS);
    let unsubscribe: (() => void) | undefined;
    stopCurrent = () => {
      clearTimeout(timeout);
      unsubscribe?.();
      stopCurrent = undefined;
    };
    // Releasing the thread stores it.
    unsubscribe = registry.subscribe(
      options.stateAtom(shell.environmentId, shell.id),
      (result) => {
        const status = AsyncResult.isSuccess(result) ? result.value.status : undefined;
        if (status === "live" || status === "deleted") setTimeout(() => finish(true), 0);
      },
      { immediate: true },
    );
  };

  const onChange = () => schedule(START_DELAY_MS);
  const stopShells = registry.subscribe(options.shellsAtom, onChange, { immediate: true });
  const stopEnvironments = registry.subscribe(options.environmentsAtom, onChange);
  return () => {
    stopShells();
    stopEnvironments();
    clearTimeout(timer);
    stopCurrent?.();
  };
}

export const installThreadSync = () =>
  createThreadSync({
    registry: appAtomRegistry,
    shellsAtom: environmentThreadShells.navigationThreadShellsAtom,
    environmentsAtom: workspaceConnections.environmentsAtom,
    stateAtom: environmentThreads.stateAtom,
    isConstrained: isEnvironmentLinkConstrained,
  });

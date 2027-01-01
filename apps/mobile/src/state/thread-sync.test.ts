import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("./threads", () => ({ environmentThreads: {}, environmentThreadShells: {} }));
vi.mock("./workspace", () => ({ workspaceConnections: {} }));

import { createThreadSync } from "./thread-sync";

const HOME = EnvironmentId.make("home");

function setup(count: number) {
  const registry = AtomRegistry.make();
  const opened: string[] = [];
  let constrained = false;
  const shell = (index: number, minute = index) => ({
    environmentId: HOME,
    id: ThreadId.make(`thread-${index}`),
    updatedAt: new Date(minute * 60_000).toISOString(),
    archivedAt: null,
  });
  const shellsAtom = Atom.make(Array.from({ length: count }, (_, index) => shell(index)));
  const environmentsAtom = Atom.make([{ environmentId: HOME, connectionState: "connected" }]);
  const live: EnvironmentThreadState = { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "live" };
  const stop = createThreadSync({
    registry,
    shellsAtom,
    environmentsAtom,
    stateAtom: (_, threadId) =>
      Atom.make(() => {
        opened.push(threadId);
        return AsyncResult.success(live);
      }),
    isConstrained: () => constrained,
  });
  return {
    opened,
    shell,
    stop,
    setShells: (shells: ReturnType<typeof shell>[]) => registry.set(shellsAtom, shells),
    setConstrained: (value: boolean) => {
      constrained = value;
    },
  };
}

describe("thread sync", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("stores the 20 most recent threads once, newest first", async () => {
    const sync = setup(25);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(sync.opened).toEqual(Array.from({ length: 20 }, (_, index) => `thread-${24 - index}`));
    sync.stop();
  });

  it("fetches nothing ahead on a slow link, and starts once it is fast again", async () => {
    const sync = setup(3);
    sync.setConstrained(true);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(sync.opened).toEqual([]);
    sync.setConstrained(false);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(sync.opened).toHaveLength(3);
    sync.stop();
  });

  it("syncs a changed thread again, at most once a minute", async () => {
    const sync = setup(1);
    await vi.advanceTimersByTimeAsync(6_000);
    for (let change = 1; change <= 20; change += 1) {
      sync.setShells([sync.shell(0, change)]);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(sync.opened).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sync.opened).toHaveLength(2);
    sync.stop();
  });
});

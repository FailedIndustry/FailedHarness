import { registerEnvironmentLink } from "@t3tools/client-runtime/environment-link";
import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";
import { vi } from "vite-plus/test";

vi.mock("./threads", () => ({ threadEnvironment: {} }));
vi.mock("./thread-outbox", () => ({ threadOutboxManager: {} }));
vi.mock("./workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return { workspaceConnections: { environmentsAtom: Atom.make([]).pipe(Atom.keepAlive) } };
});

import { appAtomRegistry } from "./atom-registry";
import { workspaceLinkQualityAtom } from "./connection-quality";
import { workspaceConnections } from "./workspace";

it.effect("shows the best link, so a computer that is off does not look like a bad signal", () =>
  Effect.gen(function* () {
    const environments = (states: Readonly<Record<string, string>>, isEnabled = true) =>
      appAtomRegistry.set(
        workspaceConnections.environmentsAtom as unknown as Atom.Writable<ReadonlyArray<unknown>>,
        Object.entries(states).map(([environmentId, connectionState]) => ({
          environmentId,
          connectionState,
          isEnabled,
        })),
      );
    const quality = () => appAtomRegistry.get(workspaceLinkQualityAtom);
    assert.isNull(quality());
    yield* registerEnvironmentLink(EnvironmentId.make("desk"), {
      isConstrained: () => true,
      health: () => ({ roundTripMs: 400, stalled: false }),
    });
    environments({ laptop: "offline", desk: "connected" });
    assert.strictEqual(quality(), "slow");
    environments({ laptop: "offline", desk: "reconnecting" });
    assert.strictEqual(quality(), "connecting");
    environments({ laptop: "connected" }, false);
    assert.isNull(quality());
  }),
);

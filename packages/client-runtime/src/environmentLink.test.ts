import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AtomRegistry } from "effect/reactivity";

import {
  environmentLinkHealthAtom,
  linkQuality,
  makeActivityLeases,
  notifyEnvironmentLinks,
  registerEnvironmentLink,
} from "./environmentLink.ts";

const environmentId = EnvironmentId.make("environment-link-test");
const health = () => ({ roundTripMs: 0, stalled: false });
const report = (focused: boolean) => ({
  clientId: "client",
  clientKind: "web" as const,
  visible: true,
  focused,
  recentlyInteracted: false,
  scopes: [],
});

describe("makeActivityLeases", () => {
  it.effect("renews every report on a fast link", () =>
    Effect.gen(function* () {
      yield* registerEnvironmentLink(environmentId, { isConstrained: () => false, health });
      const leaseFor = makeActivityLeases();
      assert.deepStrictEqual(leaseFor(environmentId, report(true), 0), { ttlMs: 45_000 });
      assert.deepStrictEqual(leaseFor(environmentId, report(true), 25_000), { ttlMs: 45_000 });
    }),
  );

  it.effect("sends changes, new sessions and expiring leases on a slow one", () =>
    Effect.gen(function* () {
      const lease = { ttlMs: 120_000 };
      const slow = () => ({ isConstrained: () => true, health });
      yield* registerEnvironmentLink(environmentId, slow());
      const leaseFor = makeActivityLeases();
      assert.deepStrictEqual(leaseFor(environmentId, report(true), 0), lease);
      assert.isNull(leaseFor(environmentId, report(true), 25_000));
      assert.deepStrictEqual(leaseFor(environmentId, report(false), 50_000), lease);
      assert.isNull(leaseFor(environmentId, report(false), 125_000));
      assert.deepStrictEqual(leaseFor(environmentId, report(false), 150_000), lease);
      yield* registerEnvironmentLink(environmentId, slow());
      assert.deepStrictEqual(leaseFor(environmentId, report(false), 151_000), lease);
    }),
  );
});

describe("environment link health", () => {
  it.effect("follows the live session and ends with it", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      const atom = environmentLinkHealthAtom(environmentId);
      registry.mount(atom);
      assert.isNull(registry.get(atom));
      let current = { roundTripMs: 80, stalled: false };
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* registerEnvironmentLink(environmentId, {
            isConstrained: () => false,
            health: () => current,
          });
          assert.deepStrictEqual(registry.get(atom), current);
          current = { roundTripMs: 80, stalled: true };
          notifyEnvironmentLinks();
          assert.isTrue(registry.get(atom)?.stalled);
        }),
      );
      assert.isNull(registry.get(atom));
    }),
  );

  it("grades a link by its answers, and by its phase while there is none", () => {
    const answering = (roundTripMs: number) =>
      linkQuality("connected", { roundTripMs, stalled: false });
    assert.strictEqual(answering(249), "good");
    assert.strictEqual(answering(250), "slow");
    assert.strictEqual(answering(1_000), "poor");
    assert.strictEqual(linkQuality("connected", { roundTripMs: 40, stalled: true }), "poor");
    assert.strictEqual(linkQuality("reconnecting", null), "connecting");
    assert.strictEqual(linkQuality("offline", null), "offline");
  });
});

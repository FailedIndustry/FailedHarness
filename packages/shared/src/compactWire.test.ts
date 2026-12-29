import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { makeCompactDecoder, makeCompactEncoder } from "./compactWire.ts";

const roundTrip = () => {
  const encode = makeCompactEncoder();
  const decode = makeCompactDecoder();
  return (message: unknown) => decode(encode(message));
};
/** What the other end reads from JSON today. Compared as text, so key order counts too. */
const asJson = (message: unknown) => JSON.stringify(message);

const longId = (id: string) =>
  `run:thread:${encodeURIComponent(`delegated:command:${id}`)}:ordinal:3`;

const item = (id: string, change: object) => ({
  _tag: "Chunk",
  requestId: "3",
  values: [
    {
      kind: "event",
      sequence: 1_982_306,
      event: {
        id: "1982306",
        occurredAt: "2026-12-29T10:44:03.101Z",
        payload: { id: longId(id), threadId: longId("thread"), status: "running", ...change },
      },
    },
  ],
});

/** Repeats ids, keys and whole records often, because that is what the format shortens. */
function randomJson(seed: number) {
  let state = seed + 1;
  const below = (limit: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 8) % limit;
  };
  const pick = <A>(choices: ReadonlyArray<A>) => choices[below(choices.length)]!;
  const text = () =>
    pick([
      () =>
        pick([
          "a:b:c",
          longId("x"),
          "id",
          "__proto__",
          "12",
          "",
          "a\0",
          "\0a",
          "a",
          "\ud800",
          "é🙂",
        ]),
      () => `${pick(["A sentence that keeps growing", longId("x")])}${"🙂 more".repeat(below(6))}`,
      () =>
        DateTime.formatIso(DateTime.makeUnsafe(1_700_000_000_000 + below(9_000_000) * 1_000 - 5)),
      () => `0189${below(10)}3a1-7dae-4d77-a286-33bd42725e9b`.slice(0, 36),
      () => "é".repeat(below(700)),
    ])();
  const number = () =>
    pick([below(200), -below(9_000), below(9) / 7, Number.MAX_SAFE_INTEGER, -(2 ** 60), 1e300, -0]);
  const value = (depth: number): unknown =>
    pick<() => unknown>([
      () => pick([null, true, false]),
      number,
      text,
      ...(depth === 0
        ? []
        : [
            () => Array.from({ length: below(5) }, () => value(depth - 1)),
            () => Object.fromEntries(Array.from({ length: below(12) }, () => [text(), value(0)])),
            () => ({
              id: pick(["a", longId("b"), "7"]),
              left: value(depth - 1),
              ...(below(2) === 0 ? { right: value(depth - 1) } : {}),
            }),
          ]),
    ])();
  return { below, value };
}

describe("compact wire", () => {
  it.each(Array.from({ length: 40 }, (_, seed) => seed))(
    "returns any stream of JSON messages unchanged, however its bytes are cut (seed %i)",
    (seed) => {
      const { below, value } = randomJson(seed);
      const messages = Array.from({ length: 60 }, () => JSON.parse(JSON.stringify(value(4))));
      const encode = makeCompactEncoder();
      const decode = makeCompactDecoder();
      const stream = Uint8Array.from(messages.flatMap((message) => [...encode(message)]));
      const decoded: Array<unknown> = [];
      for (let start = 0; start < stream.length;) {
        const end = start + 1 + below(200);
        decoded.push(...decode(stream.slice(start, end)));
        start = end;
      }
      assert.deepStrictEqual(decoded.map(asJson), messages.map(asJson));
    },
  );

  it("stays in step after more strings, layouts and records than it remembers", () => {
    const send = roundTrip();
    for (let index = 0; index < 6_000; index += 1) {
      const message = {
        id: `record:${index % 1_500}`,
        [`field-${index % 1_300}`]: { note: `note number ${index % 5_000}`, index },
      };
      assert.deepStrictEqual(send(message), [message]);
    }
  });

  it("spends little on an update to a record the other end holds", () => {
    const encode = makeCompactEncoder();
    const first = item("a", { title: "Run the tests" });
    const second = item("a", { title: "Run the tests", status: "completed" });
    encode(first);
    encode(item("b", { title: "Something else" }));
    assert.isBelow(encode(second).length, 30);
    assert.isAbove(JSON.stringify(second).length, 300);
  });

  it("refuses bytes that are not in step instead of returning a wrong message", () => {
    const encode = makeCompactEncoder();
    encode(item("a", {}));
    const second = encode(item("a", { status: "completed" }));
    assert.throws(() => makeCompactDecoder()(second));
  });
});

import { assert, describe, it } from "@effect/vitest";

import * as CallFloor from "./CallFloor.ts";

/** What one tick sends, as [who it is for, text]. */
const read = (out: ReadonlyArray<unknown>) =>
  out.map((each) => {
    const event = each as {
      type: string;
      content?: string;
      item?: { role: string; content: Array<{ text: string }> };
    };
    if (event.type === "response.item.create") {
      assert.strictEqual(event.item!.role, "developer");
      return ["backend", event.item!.content[0]!.text];
    }
    if (event.type === "session.thinking.append") return ["note", event.content];
    assert.strictEqual(event.type, "session.commentary.append");
    return ["say", event.content];
  });

const update = (
  topic: string,
  kind: CallFloor.UpdateKind,
  overrides: Partial<Omit<CallFloor.CallUpdate, "id">> = {},
) => ({
  title: `${topic} title`,
  text: `${topic} text.`,
  next: "Pass it on.",
  topic,
  kind,
  ...overrides,
});

/** What a tick sends when it hands one update over. */
const handed = (topic: string) => [
  [
    "backend",
    `The owner is being told this now, in one line. ${topic} title: ${topic} text. Pass it on.`,
  ],
  ["say", `${topic} title: ${topic} text.`],
];

describe("CallFloor", () => {
  it("hands an awaited update over at once when nobody is speaking, and only once", () => {
    const floor = CallFloor.make();
    floor.add(update("reply", "awaited"));
    assert.deepStrictEqual(read(floor.tick(0)), handed("reply"));
    assert.deepStrictEqual(floor.tick(20_000), []);
  });

  it("waits until the owner has stopped and the voice has answered", () => {
    const floor = CallFloor.make();
    floor.heard({ type: "caller" }, 0);
    floor.add(update("reply", "awaited"));
    assert.deepStrictEqual(floor.tick(2_499), []);
    floor.heard({ type: "caller" }, 2_000);
    // Quiet long enough, but the voice still owes the owner an answer.
    assert.deepStrictEqual(floor.tick(4_500), []);
    floor.heard({ type: "voice" }, 5_000);
    assert.deepStrictEqual(floor.tick(6_499), []);
    assert.deepStrictEqual(read(floor.tick(6_500)), handed("reply"));
  });

  it("takes the floor when the voice stays silent after the owner", () => {
    const floor = CallFloor.make();
    floor.heard({ type: "caller" }, 0);
    floor.add(update("reply", "awaited"));
    assert.deepStrictEqual(floor.tick(6_999), []);
    assert.deepStrictEqual(read(floor.tick(7_000)), handed("reply"));
  });

  it("holds everything while the backend model works, and until its answer is said", () => {
    const floor = CallFloor.make();
    floor.heard({ type: "caller" }, 0);
    floor.heard({ type: "backend", working: true }, 100);
    floor.add(update("reply", "awaited"));
    // "One moment" while it works is not the answer.
    floor.heard({ type: "voice" }, 500);
    assert.deepStrictEqual(floor.tick(60_000), []);
    floor.heard({ type: "backend", working: false }, 60_000);
    assert.deepStrictEqual(floor.tick(62_000), []);
    floor.heard({ type: "voice" }, 62_000);
    assert.deepStrictEqual(floor.tick(63_499), []);
    assert.deepStrictEqual(read(floor.tick(63_500)), handed("reply"));
  });

  it("hands over one update per free moment, urgent before awaited", () => {
    const floor = CallFloor.make();
    floor.add(update("reply", "awaited"));
    floor.add(update("outage", "urgent"));
    assert.deepStrictEqual(read(floor.tick(0)), handed("outage"));
    // The voice owes the owner the first before it is handed the second.
    assert.deepStrictEqual(floor.tick(1_000), []);
    floor.heard({ type: "voice" }, 1_000);
    assert.deepStrictEqual(floor.tick(2_499), []);
    assert.deepStrictEqual(read(floor.tick(2_500)), handed("reply"));
  });

  it("counts an update heard once the voice speaks after it, and hands it again if the owner spoke first", () => {
    const floor = CallFloor.make();
    floor.add(update("reply", "awaited"));
    assert.deepStrictEqual(read(floor.tick(0)), handed("reply"));
    floor.heard({ type: "caller" }, 500);
    // The voice answers the owner, not the update it was handed.
    floor.heard({ type: "voice" }, 3_000);
    assert.deepStrictEqual(
      floor.unheard().map((each) => each.id),
      ["U1"],
    );
    assert.deepStrictEqual(read(floor.tick(4_500)), handed("reply"));
    // Words while the backend model works are not the update either.
    floor.heard({ type: "backend", working: true }, 4_600);
    floor.heard({ type: "voice" }, 4_700);
    assert.strictEqual(floor.unheard().length, 1);
    floor.heard({ type: "backend", working: false }, 4_800);
    floor.heard({ type: "voice" }, 4_900);
    assert.deepStrictEqual(floor.unheard(), []);
    assert.deepStrictEqual(floor.tick(20_000), []);
  });

  it("replaces earlier news of the same work with later news, but never a reply", () => {
    const floor = CallFloor.make();
    floor.heard({ type: "caller" }, 0);
    floor.add(update("export", "parked", { text: "First." }));
    floor.add(update("export", "parked", { text: "Second." }));
    floor.add(update("other", "parked"));
    // A reply takes the place of the news before it, and keeps the higher kind.
    floor.add(update("export", "awaited", { text: "Third." }));
    assert.deepStrictEqual(
      floor.unheard().map(({ id, kind, text }) => ({ id, kind, text })),
      [
        { id: "U1", kind: "awaited", text: "Third." },
        { id: "U2", kind: "parked", text: "other text." },
      ],
    );
    // What follows a reply on the same work is new: the owner asked for the reply itself.
    floor.add(update("export", "awaited", { text: "Fourth." }));
    floor.add(update("export", "parked", { text: "Fifth." }));
    assert.deepStrictEqual(
      floor.unheard().map(({ id, text }) => [id, text]),
      [
        ["U1", "Third."],
        ["U2", "other text."],
        ["U3", "Fourth."],
        ["U4", "Fifth."],
      ],
    );
  });

  it("lists parked updates silently, and only when the list changes", () => {
    const floor = CallFloor.make();
    floor.add(update("docs", "parked"));
    floor.add(update("bench", "parked"));
    const listed =
      "Waiting for the owner, by id: [U1] docs title; [U2] bench title. Leave these until they ask what is new or turn to one of them.";
    assert.deepStrictEqual(read(floor.tick(0)), [
      ["note", listed],
      ["backend", listed],
    ]);
    assert.deepStrictEqual(floor.tick(300), []);
    // An awaited update says itself; the list of what waits has not changed.
    floor.add(update("reply", "awaited"));
    assert.deepStrictEqual(read(floor.tick(600)), handed("reply"));
    floor.heard({ type: "voice" }, 600);

    assert.deepStrictEqual(floor.take("u1"), {
      title: "docs title",
      update: "docs text.",
      next: "Pass it on.",
      stillWaiting: "[U2] bench title",
    });
    const left =
      "Waiting for the owner, by id: [U2] bench title. Leave these until they ask what is new or turn to one of them.";
    assert.deepStrictEqual(read(floor.tick(2_100)), [
      ["note", left],
      ["backend", left],
    ]);
    assert.deepStrictEqual(floor.take("U2").stillWaiting, "nothing");
    assert.deepStrictEqual(read(floor.tick(2_400)), [
      ["note", "Nothing is waiting for the owner now."],
      ["backend", "Nothing is waiting for the owner now."],
    ]);
  });

  it("tells silent notes, then the list, then one update, all when the floor is free", () => {
    const floor = CallFloor.make();
    floor.heard({ type: "caller" }, 0);
    floor.note("A change in what is running.");
    floor.add(update("docs", "parked"));
    floor.add(update("reply", "awaited"));
    assert.deepStrictEqual(floor.tick(2_000), []);
    floor.heard({ type: "voice" }, 1_000);
    const listed =
      "Waiting for the owner, by id: [U1] docs title. Leave these until they ask what is new or turn to one of them.";
    assert.deepStrictEqual(read(floor.tick(2_500)), [
      ["note", "A change in what is running."],
      ["backend", "A change in what is running."],
      ["note", listed],
      ["backend", listed],
      ...handed("reply"),
    ]);
  });

  it("says what an update gives the voice to say, and keeps the rest for the backend", () => {
    const floor = CallFloor.make();
    floor.add({
      title: "Notice K7Q2: Main is broken",
      text: "[K7Q2] Main is broken.",
      said: "Main is broken.",
      next: "Pass it on without reading out the code.",
      topic: "K7Q2",
      kind: "urgent",
    });
    assert.deepStrictEqual(read(floor.tick(0)), [
      [
        "backend",
        "The owner is being told this now, in one line. Notice K7Q2: Main is broken: [K7Q2] Main is broken. Pass it on without reading out the code.",
      ],
      ["say", "Main is broken."],
    ]);
  });

  it("reads out what the owner asks for, by id or the oldest", () => {
    const floor = CallFloor.make();
    assert.deepStrictEqual(floor.take(""), { error: "Nothing is waiting." });
    floor.add(update("docs", "parked"));
    floor.add(update("reply", "awaited"));
    assert.deepStrictEqual(floor.take("U9"), {
      error: "There is no U9.",
      waiting: "[U1] docs title; [U2] reply title",
    });
    assert.strictEqual(floor.take(" ").title, "docs title");
    // Read out before the floor was free, it is not handed over again.
    assert.strictEqual(floor.take("u2").update, "reply text.");
    assert.deepStrictEqual(floor.unheard(), []);
    assert.deepStrictEqual(read(floor.tick(0)), [
      ["note", "Nothing is waiting for the owner now."],
      ["backend", "Nothing is waiting for the owner now."],
    ]);
  });

  it("holds a goodbye for what the owner is owed, once, and leaves parked updates for the app", () => {
    const floor = CallFloor.make();
    floor.add(update("docs", "parked"));
    assert.isNull(floor.leaving());
    floor.add(update("reply", "awaited"));
    floor.add(update("outage", "urgent", { said: "**Main** is broken." }));
    // Handed over and not yet heard is still owed.
    floor.tick(0);
    assert.strictEqual(floor.leaving(), "reply title: reply text. Main is broken.");
    assert.deepStrictEqual(
      floor.unheard().map((each) => each.topic),
      ["docs"],
    );
    assert.isNull(floor.leaving());
  });

  it("keeps what was handed over and not heard among what is unheard", () => {
    const floor = CallFloor.make();
    floor.add(update("reply", "awaited"));
    floor.add(update("docs", "parked"));
    floor.tick(0);
    assert.deepStrictEqual(
      floor.unheard().map(({ topic, kind }) => [topic, kind]),
      [
        ["reply", "awaited"],
        ["docs", "parked"],
      ],
    );
  });
});

describe("oneLine", () => {
  it("drops markdown, links, code and list marks", () => {
    assert.strictEqual(
      CallFloor.oneLine(
        [
          "## Started **Invoice CSV export** from `main`.",
          "",
          "- Base: main.",
          "* Watch out for [Invoice pagination](https://github.com/acme/app/pull/41).",
          "1. See https://example.com/x for more.",
          "> Quoted.",
          "```sh",
          "vp run check:changed",
          "```",
          "Done.",
        ].join("\n"),
      ),
      "Started Invoice CSV export from main. Base: main. Watch out for Invoice pagination. See for more. Quoted. Done.",
    );
  });

  it("cuts long text at the last sentence that fits, or with an ellipsis", () => {
    const sentence = "The export finished and every test passed. ";
    const long = CallFloor.oneLine(sentence.repeat(10));
    assert.strictEqual(long, sentence.repeat(4).trim());
    assert.isAtMost(long.length, 200);

    const runOn = CallFloor.oneLine("word ".repeat(100));
    assert.isTrue(runOn.endsWith("word…"));
    assert.isAtMost(runOn.length, 201);
    // A sentence that ends too early to carry the line is not where it is cut.
    const early = CallFloor.oneLine(`Short. ${"word ".repeat(100)}`);
    assert.isTrue(early.endsWith("…"));
  });
});

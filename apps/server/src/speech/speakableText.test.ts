import { describe, expect, it } from "@effect/vitest";

import { speakableSentences } from "./speakableText.ts";

describe("speakableSentences", () => {
  it.each([
    {
      name: "a coordinator reply with links and a list",
      input:
        "Started **two** threads from `main`:\n- [Invoice export](t3-thread://local/abc) watches #39\n- PR https://github.com/acme/app/pull/41 is ready\n\nNothing needs you.",
      expected: [
        "Started two threads from main:",
        "Invoice export watches #39.",
        "PR a link is ready.",
        "Nothing needs you.",
      ],
    },
    {
      name: "code is not read out",
      input: "Run this:\n```sh\nvp test run\n```\nThen tell me.",
      expected: ["Run this:", "Then tell me."],
    },
    {
      name: "identifiers keep their underscores",
      input: "It calls read_review_queue first. Done!",
      expected: ["It calls read_review_queue first.", "Done!"],
    },
    { name: "nothing speakable", input: "---\n| |\n", expected: [] },
  ])("$name", ({ input, expected }) => {
    expect(speakableSentences(input)).toEqual(expected);
  });
});

import { describe, expect, it } from "vite-plus/test";

import * as OwnerWords from "./OwnerWords.ts";

describe("OwnerWords", () => {
  it("quotes what was handed over last, with words that came in late", () => {
    const words = OwnerWords.make();
    words.heard("Is everything on main?");
    words.handedOver();
    words.heard("Ask it if it's ready");
    // The voice can hand the same words over twice.
    words.handedOver();
    words.handedOver();
    words.heard(" to merge.");
    expect(words.message("")).toContain(`"Ask it if it's ready to merge."`);
    expect(words.message("")).not.toContain("on main");
    expect(words.message("It is PR 27.")).toMatch(
      /"Ask it if it's ready to merge\."[\s\S]*It is PR 27\.$/,
    );
  });

  it("falls back to the added context when no words were heard", () => {
    expect(OwnerWords.make().message(" Ship it. ")).toBe("Ship it.");
  });
});

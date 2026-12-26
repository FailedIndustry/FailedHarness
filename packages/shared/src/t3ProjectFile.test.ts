import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { parseT3ProjectFile, T3ProjectFileFromJson } from "./t3ProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(T3ProjectFileFromJson);

describe("T3ProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });
});

describe("parseT3ProjectFile", () => {
  it("reads project defaults from JSONC with a URL in a block comment", () => {
    expect(
      parseT3ProjectFile(`{
        /* See https://t3.codes/schema/t3.json */
        "defaultThreadEnvMode": "worktree"
      }`),
    ).toEqual({ defaultThreadEnvMode: "worktree" });
  });

  it("reads compute hints and rejects unknown modes and unbounded patterns", () => {
    const parse = (compute: unknown) => parseT3ProjectFile(JSON.stringify({ compute }));
    const compute = {
      tools: ["rust-1.86", "uv-0.6"],
      ignore: ["target/**"],
      artifacts: ["dist/**"],
      gpu: { train: "exclusive", test: "shared" },
      isolation: "sealed",
    };
    expect(parse(compute)).toEqual({ compute });
    expect(parse({})).toEqual({ compute: {} });
    expect(parse({ tools: [""] })).toBeNull();
    expect(parse({ tools: ["../escape"] })).toBeNull();
    expect(parse({ tools: ["a..b"] })).toBeNull();
    expect(parse({ tools: ["bad/name"] })).toBeNull();
    expect(parse({ tools: ["rust-1.86@2"] })).toEqual({ compute: { tools: ["rust-1.86@2"] } });
    expect(parse({ tools: Array.from({ length: 101 }, () => "rust") })).toBeNull();
    expect(parse({ gpu: { train: "half" } })).toBeNull();
    expect(parse({ gpu: { "": "shared" } })).toBeNull();
    expect(parse({ isolation: "none" })).toBeNull();
    expect(parse({ ignore: [""] })).toBeNull();
    expect(parse({ ignore: Array.from({ length: 101 }, () => "a") })).toBeNull();
    const gpu = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`task-${i}`, "shared"]));
    expect(parse({ gpu })).toBeNull();
  });
});

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as CallRecord from "./CallRecord.ts";

const layer = CallRecord.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-call-record-" })),
  Layer.provideMerge(NodeServices.layer),
);

describe("CallRecord", () => {
  it.effect("keeps a call as one file of lines, in order, in the server's data folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const record = yield* (yield* CallRecord.CallRecord).open("inbound");
      yield* record({
        from: "model",
        event: { type: "session.input_transcript.delta", delta: "Hi" },
      });
      yield* record({ from: "flag", wanted: "A shorter answer." });

      const directory = path.join(stateDir, "voice-calls");
      const [file] = yield* fs.readDirectory(directory);
      assert.match(file ?? "", /-inbound\.ndjson$/);
      const lines = (yield* fs.readFileString(path.join(directory, file ?? "")))
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as { at: number } & Record<string, unknown>);
      assert.deepStrictEqual(
        lines.map(({ at: _, ...entry }) => entry),
        [
          { from: "model", event: { type: "session.input_transcript.delta", delta: "Hi" } },
          { from: "flag", wanted: "A shorter answer." },
        ],
      );
      assert.isNumber(lines[0]?.at);
    }).pipe(Effect.provide(layer)),
  );
});

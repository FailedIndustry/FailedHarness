import * as HostProcess from "@t3tools/shared/HostProcess";
import { worktreeComputeId } from "@t3tools/shared/computeEnvironment";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";

/** Drops a worktree's `farm` build cache, when `farm` is installed. Never fails. */
export const makeDropWorktreeCache = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const userInstall = path.join(yield* HostProcess.HomeDirectory, ".local", "bin", "farm");

  const resolve = (command: string) =>
    resolveCommandPath(command, { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );

  return Effect.fn("dropWorktreeCache")(
    function* (worktreePath: string) {
      const farm = (yield* resolve("farm")) ?? (yield* resolve(userInstall));
      if (farm === null) return;
      const id = worktreeComputeId(worktreePath);
      const { code } = yield* runner.run({
        command: farm,
        args: ["cache", "drop", id],
        timeout: "3 seconds",
      });
      if (code !== 0) yield* Effect.logDebug("farm cache drop failed", { id, code });
    },
    Effect.catchCause((cause) => Effect.logDebug("farm cache drop failed", { cause })),
  );
});

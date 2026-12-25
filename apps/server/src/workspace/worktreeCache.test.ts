// @effect-diagnostics nodeBuiltinImport:off -- a fake farm binary lives in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { worktreeComputeId } from "@t3tools/shared/computeEnvironment";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";

import * as ProcessRunner from "../processRunner.ts";
import { makeDropWorktreeCache } from "./worktreeCache.ts";

const worktreePath = "/worktrees/feature";

const exited = (code: number) =>
  Effect.succeed<ProcessRunner.ProcessRunOutput>({
    stdout: "",
    stderr: "",
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  });

const dropWith = (
  farm: "on PATH" | "in ~/.local/bin" | "absent",
  result: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
) =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-worktree-cache-"))),
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    const bin = NodePath.join(root, "bin");
    const userBin = NodePath.join(root, ".local", "bin");
    for (const dir of [bin, userBin]) NodeFS.mkdirSync(dir, { recursive: true });
    const binary = NodePath.join(farm === "on PATH" ? bin : userBin, "farm");
    if (farm !== "absent") NodeFS.writeFileSync(binary, "", { mode: 0o755 });

    const calls: Array<ProcessRunner.ProcessRunInput> = [];
    const drop = yield* makeDropWorktreeCache.pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (input) =>
          Effect.suspend(() => {
            calls.push(input);
            return result;
          }),
      }),
      Effect.provideService(HostProcess.Environment, { PATH: bin }),
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.Platform, "linux"),
    );
    yield* drop(worktreePath);
    return { calls, binary };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("makeDropWorktreeCache", () => {
  it.effect.each(["on PATH", "in ~/.local/bin"] as const)(
    "drops the cache under the launch id with farm %s",
    (farm) =>
      Effect.gen(function* () {
        const { calls, binary } = yield* dropWith(farm, exited(0));
        expect(calls).toEqual([
          {
            command: binary,
            args: ["cache", "drop", worktreeComputeId(worktreePath)],
            timeout: "3 seconds",
          },
        ]);
      }),
  );

  it.effect("runs nothing without farm and survives a farm that fails or hangs", () =>
    Effect.gen(function* () {
      expect((yield* dropWith("absent", exited(0))).calls).toEqual([]);
      const timedOut = new ProcessRunner.ProcessTimeoutError({
        command: "farm",
        argumentCount: 3,
        timeoutMs: 3_000,
      });
      for (const result of [exited(2), Effect.fail(timedOut)]) {
        expect((yield* dropWith("on PATH", result)).calls).toHaveLength(1);
      }
    }),
  );
});

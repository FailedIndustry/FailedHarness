// @effect-diagnostics nodeBuiltinImport:off -- probes real paths in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { withComputeEnvironment, worktreeComputeId } from "./computeEnvironment.ts";

const makeHost = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-compute-env-"));
  const home = NodePath.join(root, "home");
  const runtimeDir = NodePath.join(root, "run");
  NodeFS.mkdirSync(home);
  return {
    home,
    runtimeDir,
    env: { PATH: NodePath.join(root, "bin"), XDG_RUNTIME_DIR: runtimeDir },
    makeDir: (...parts: ReadonlyArray<string>) => {
      const dir = NodePath.join(root, ...parts);
      NodeFS.mkdirSync(dir, { recursive: true });
      return dir;
    },
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
};

describe("worktreeComputeId", () => {
  it("is stable per path, unique across paths, and safe as a file name", () => {
    const id = worktreeComputeId("/worktrees/a/My Feature");
    expect(id).toMatch(/^my-feature-[0-9a-f]{16}$/);
    expect(worktreeComputeId("/worktrees/a/My Feature/")).toBe(id);
    expect(worktreeComputeId("/worktrees/b/My Feature")).not.toBe(id);
    expect(worktreeComputeId("/worktrees/日本")).toMatch(/^[0-9a-f]{16}$/);
    expect(worktreeComputeId(`/worktrees/${"x".repeat(300)}`).length).toBeLessThan(64);
  });
});

describe("withComputeEnvironment", () => {
  it("leaves the environment alone when farm is not installed", () => {
    using host = makeHost();
    expect(withComputeEnvironment(host.env, host.home, "/worktrees/a")).toBe(host.env);
    // A file where the shim directory belongs is not an install.
    const env = { ...host.env, FARM_SHIM_DIR: process.execPath };
    expect(withComputeEnvironment(env, host.home, "/worktrees/a")).toBe(env);
  });

  it("prepends the shim directory once and identifies only worktrees", () => {
    using host = makeHost();
    const shims = host.makeDir("home", ".local", "share", "farm", "shims");
    const env = withComputeEnvironment(host.env, host.home, "/worktrees/a");
    expect(env).toEqual({
      ...host.env,
      PATH: `${shims}${NodePath.delimiter}${host.env.PATH}`,
      T3_WORKTREE_ID: worktreeComputeId("/worktrees/a"),
    });
    expect(withComputeEnvironment(env, host.home, "/worktrees/a")).toEqual(env);
    // An id inherited from the shell that started the server names another thread's worktree.
    expect(withComputeEnvironment(env, host.home)).not.toHaveProperty("T3_WORKTREE_ID");
    expect(withComputeEnvironment({ CUSTOM: "1" }, host.home)).toEqual({ CUSTOM: "1" });

    const custom = host.makeDir("custom");
    expect(withComputeEnvironment({ ...host.env, FARM_SHIM_DIR: custom }, host.home).PATH).toBe(
      `${custom}${NodePath.delimiter}${host.env.PATH}`,
    );
  });

  it("exports a configured socket, or the default one only while it exists", () => {
    using host = makeHost();
    const socketOf = (env: NodeJS.ProcessEnv) =>
      withComputeEnvironment({ ...host.env, ...env }, host.home).T3_COMPUTE_SOCKET;
    expect(socketOf({ FARM_SOCKET: "/farm.sock" })).toBe("/farm.sock");
    expect(socketOf({ FARM_SOCKET: "/farm.sock", T3_COMPUTE_SOCKET: "/t3.sock" })).toBe("/t3.sock");
    expect(socketOf({})).toBeUndefined();
    const socket = NodePath.join(host.makeDir("run", "farm"), "node.sock");
    NodeFS.writeFileSync(socket, "");
    expect(socketOf({})).toBe(socket);
  });

  it("exports T3_WORKTREE_ID when ~/.local/bin/farm exists even without shims or a socket", () => {
    using host = makeHost();
    const bin = host.makeDir("home", ".local", "bin");
    NodeFS.writeFileSync(NodePath.join(bin, "farm"), "");
    const env = withComputeEnvironment(host.env, host.home, "/worktrees/a");
    expect(env).toEqual({
      ...host.env,
      T3_WORKTREE_ID: worktreeComputeId("/worktrees/a"),
    });
  });
});

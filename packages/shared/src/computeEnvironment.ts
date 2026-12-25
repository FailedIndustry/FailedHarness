// @effect-diagnostics nodeBuiltinImport:off -- hashes a path and probes the host, from synchronous env builders.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const WORKTREE_ID_ENV = "T3_WORKTREE_ID";

/** Keys a worktree's build cache. Launch and cleanup must both derive it here, or drops miss. */
export function worktreeComputeId(worktreePath: string): string {
  const resolved = NodePath.resolve(worktreePath);
  const slug = NodePath.basename(resolved)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");
  const hash = NodeCrypto.createHash("sha256").update(resolved).digest("hex").slice(0, 16);
  return slug ? `${slug}-${hash}` : hash;
}

/**
 * Lets an agent or terminal use an installed `farm`: its shims on PATH, its socket, and the
 * worktree's cache id. Without `farm`, returns `env` itself.
 */
export function withComputeEnvironment(
  env: NodeJS.ProcessEnv,
  homeDirectory: string,
  worktreePath: string | null = null,
): NodeJS.ProcessEnv {
  const shimDir =
    env.FARM_SHIM_DIR || NodePath.join(homeDirectory, ".local", "share", "farm", "shims");
  // The trailing "/." matches only a directory, and existsSync never throws.
  const hasShims = NodeFS.existsSync(`${shimDir}/.`);
  const hasUserBinary = NodeFS.existsSync(NodePath.join(homeDirectory, ".local", "bin", "farm"));
  const defaultSocket =
    env.XDG_RUNTIME_DIR && NodePath.join(env.XDG_RUNTIME_DIR, "farm", "node.sock");
  const socket =
    env.T3_COMPUTE_SOCKET ||
    env.FARM_SOCKET ||
    (defaultSocket && NodeFS.existsSync(defaultSocket) ? defaultSocket : undefined);
  const installed = hasShims || socket !== undefined || hasUserBinary;
  if (!installed && env[WORKTREE_ID_ENV] === undefined) return env;

  const next = { ...env };
  // A server started from an agent's shell inherits that agent's id.
  delete next[WORKTREE_ID_ENV];
  if (installed && worktreePath !== null) next[WORKTREE_ID_ENV] = worktreeComputeId(worktreePath);
  if (socket !== undefined) next.T3_COMPUTE_SOCKET = socket;
  // An env without PATH is a partial overlay; a PATH of only shims would hide every other tool.
  if (hasShims && env.PATH && env.PATH.split(NodePath.delimiter)[0] !== shimDir) {
    next.PATH = `${shimDir}${NodePath.delimiter}${env.PATH}`;
  }
  return next;
}

import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HarnessDescription } from "@t3tools/contracts/harness";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { HarnessStreamShortcut } from "@t3tools/shared/harnessStreamKeys";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { effectiveShortcutsForCommand } from "../../keybindings";
import { isMacPlatform } from "../../lib/utils";

/** A checkout a harness session runs in, and the thread it belongs to when there is one. */
export interface HarnessCheckout {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly worktreePath: string;
  readonly threadId: ThreadId | null;
  readonly claim?: { readonly id: string; readonly title: string; readonly head: string };
}

/** Sent to the thread's agent as written; it names the MCP tools, so it stays English. */
export const PLAYTEST_PROMPT =
  "Run a playtest of this branch with the project's harness: call harness_session_start (it runs hidden and recorded), play each claim of the change through the harness's own commands, mark what you see with harness_mark, then call harness_session_stop, which stores the review packet. Report each claim as seen or not.";

export const MARK_LAST_SECONDS_CHOICES = [10, 30, 60] as const;

/** What the clip shortcut marks while the range is left on "Now". */
export const MARK_CLIP_DEFAULT_SECONDS = 30;

const HARNESS_MARK_COMMANDS = ["harness.markScreenshot", "harness.markClip"] as const;
export type HarnessMarkCommand = (typeof HARNESS_MARK_COMMANDS)[number];

export const isHarnessMarkCommand = (value: unknown): value is HarnessMarkCommand =>
  HARNESS_MARK_COMMANDS.some((command) => command === value);

/** The mark shortcuts as the stream page matches them: `mod` is the platform's own key. */
export function harnessStreamShortcuts(
  keybindings: ResolvedKeybindingsConfig,
  platform: string,
): ReadonlyArray<HarnessStreamShortcut> {
  const mac = isMacPlatform(platform);
  return HARNESS_MARK_COMMANDS.flatMap((command) =>
    effectiveShortcutsForCommand(keybindings, command, { platform }).map((shortcut) => ({
      command,
      key: shortcut.key,
      metaKey: shortcut.metaKey || (shortcut.modKey && mac),
      ctrlKey: shortcut.ctrlKey || (shortcut.modKey && !mac),
      shiftKey: shortcut.shiftKey,
      altKey: shortcut.altKey,
    })),
  );
}

/** A checkout offers play only when its `t3.json` declares a harness. */
export const offersHarness = (
  description: HarnessDescription | null | undefined,
): description is HarnessDescription =>
  description != null && description.declared !== null && description.blocked !== "not-declared";

/**
 * Why "Play this branch" cannot start, or null. An unapproved harness is not a reason: starting
 * asks for the approval.
 */
export function playDisabledReason(
  input: {
    readonly description: HarnessDescription;
    readonly hasCheckout: boolean;
    readonly canOperate: boolean;
  },
  resolve: MessageResolver,
): string | null {
  if (!input.hasCheckout) return resolve(msg("Start a thread on this branch to play it."));
  if (!input.canOperate) return resolve(msg("This connection cannot start harness sessions."));
  return harnessBlockReason(input.description, resolve);
}

/** Why the agent cannot run a playtest from this thread, or null. */
export function playtestDisabledReason(
  input: {
    readonly description: HarnessDescription;
    readonly hasCheckout: boolean;
    readonly canOperate: boolean;
    readonly runtimeMode: RuntimeMode | null;
  },
  resolve: MessageResolver,
): string | null {
  const play = playDisabledReason(input, resolve);
  if (play !== null) return play;
  if (input.runtimeMode !== null && input.runtimeMode !== "full-access") {
    return resolve(
      msg("The agent can run the harness only from a thread in Full access. Switch it first."),
    );
  }
  return null;
}

export function harnessBlockReason(
  description: HarnessDescription,
  resolve: MessageResolver,
): string | null {
  switch (description.blocked) {
    case "not-found":
      return resolve(msg("The harness path in t3.json is not a file in this checkout."));
    case "policy":
      return description.policyBy === null
        ? resolve(msg("Your organization's policy turns project commands off."))
        : resolve(
            msg`${{ organization: description.policyBy }}'s policy turns project commands off.`,
          );
    case "not-permitted":
      return resolve(msg("This connection may not run project commands."));
    default:
      return null;
  }
}

/**
 * The stream page's address. The server answers a path on itself, so another environment's
 * page is reached through that environment's own base URL.
 */
export function harnessViewerUrl(httpBaseUrl: string | null, path: string): string {
  if (httpBaseUrl === null) return path;
  // A base reached under a path prefix (a relay, a reverse proxy) keeps it: the page derives its
  // assets and signalling from its own address, so the prefix must stay in front of the path.
  const prefix = new URL(httpBaseUrl).pathname.replace(/\/+$/, "");
  return environmentEndpointUrl(httpBaseUrl, `${prefix}${path}`);
}

/** The most recently updated live thread on a branch with a checkout of its own. */
export function pickBranchCheckoutThread<
  T extends {
    readonly projectId: ProjectId;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly archivedAt: unknown;
    readonly updatedAt: { readonly epochMilliseconds: number } | string;
  },
>(
  threads: ReadonlyArray<T>,
  change: { readonly projectId: ProjectId; readonly branch: string },
): (T & { readonly worktreePath: string }) | null {
  let best: (T & { readonly worktreePath: string }) | null = null;
  for (const thread of threads) {
    if (
      thread.projectId !== change.projectId ||
      thread.branch !== change.branch ||
      thread.worktreePath === null ||
      thread.archivedAt !== null
    )
      continue;
    if (best === null || updatedMs(thread) > updatedMs(best))
      best = thread as T & { readonly worktreePath: string };
  }
  return best;
}

const updatedMs = (thread: {
  readonly updatedAt: { readonly epochMilliseconds: number } | string;
}) =>
  typeof thread.updatedAt === "string"
    ? Date.parse(thread.updatedAt)
    : thread.updatedAt.epochMilliseconds;

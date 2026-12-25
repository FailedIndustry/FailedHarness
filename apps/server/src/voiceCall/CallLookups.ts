import { PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH } from "@t3tools/contracts/project";
import { THREAD_SEARCH_QUERY_MAX_LENGTH } from "@t3tools/contracts/threadSearch";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as IssueService from "../issue/IssueService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProjectCoordinator from "../project/ProjectCoordinator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";

/** A result lands in a voice model's context, so each is cut to about 4,000 characters. */
const CALL_LOOKUP_LIMITS = {
  threads: 10,
  pullRequests: 15,
  issues: 20,
  codeMatches: 30,
  fileLines: 150,
  fileCharacters: 4_000,
} as const;

/** A lookup that could not answer, with the sentence the model says instead. */
class CallLookupRefusal extends Schema.TaggedError<CallLookupRefusal>()("CallLookupRefusal", {
  sentence: Schema.String,
}) {}
const isRefusal = Schema.is(CallLookupRefusal);

type Failed = { readonly error: string };

export class CallLookups extends Context.Service<
  CallLookups,
  {
    /** Threads whose title or messages match, in one project or across all of them. */
    readonly searchThreads: (input: {
      readonly query: string;
      readonly project?: string | undefined;
    }) => Effect.Effect<
      | {
          readonly matches: ReadonlyArray<{
            readonly project: string;
            readonly thread: string;
            readonly snippet: string | null;
          }>;
          readonly more: number;
        }
      | Failed
    >;
    readonly pullRequests: (input: { readonly project: string }) => Effect.Effect<
      | {
          readonly project: string;
          readonly pullRequests: ReadonlyArray<{
            readonly number: number;
            readonly title: string;
            readonly author: string | null;
            readonly draft: boolean;
            readonly review: string | null;
            readonly checks: string | null;
          }>;
          readonly more: number;
        }
      | Failed
    >;
    readonly issues: (input: {
      readonly project: string;
      readonly query?: string | undefined;
    }) => Effect.Effect<
      | {
          readonly project: string;
          readonly issues: ReadonlyArray<{
            readonly key: string;
            readonly title: string;
            readonly state: string;
          }>;
          readonly more: number;
        }
      | Failed
    >;
    /** Lines of the project's files containing the text, as `path:line: text`. */
    readonly searchCode: (input: {
      readonly project: string;
      readonly query: string;
    }) => Effect.Effect<
      | {
          readonly project: string;
          readonly matches: ReadonlyArray<string>;
          readonly truncated: boolean;
        }
      | Failed
    >;
    /** A page of a text file inside the project's folder; `nextLine` continues it. */
    readonly readFile: (input: {
      readonly project: string;
      readonly path: string;
      readonly fromLine?: number | undefined;
    }) => Effect.Effect<
      | {
          readonly project: string;
          readonly path: string;
          readonly fromLine: number;
          readonly toLine: number;
          readonly totalLines: number;
          readonly nextLine: number | null;
          readonly text: string;
        }
      | Failed
    >;
  }
>()("t3/voiceCall/CallLookups") {}

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const refuse = (sentence: string) => new CallLookupRefusal({ sentence });

/** Refusals become their sentence; anything else is logged and answered with `fallback`. */
const answer =
  (fallback: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | Failed, never, R> =>
    effect.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const refusal = Option.filter(Cause.findErrorOption(cause), isRefusal);
        if (Option.isSome(refusal)) return Effect.succeed({ error: refusal.value.sentence });
        return Effect.logWarning(fallback, cause).pipe(Effect.as({ error: fallback }));
      }),
    );

/** A path said aloud, refused when it is absolute or climbs above the project's folder. */
const relativeInside = (path: string) => {
  if (/^([\\/~]|[a-zA-Z]:)/.test(path)) return false;
  let depth = 0;
  for (const segment of path.split(/[\\/]/)) {
    if (segment === "..") depth -= 1;
    else if (segment !== "." && segment !== "") depth += 1;
    if (depth < 0) return false;
  }
  return true;
};

const make = Effect.gen(function* () {
  const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
  const projects = yield* ProjectService.ProjectService;
  const threadSearch = yield* ThreadSearch.ThreadSearch;
  const pullRequestService = yield* PullRequestService.PullRequestService;
  const issueService = yield* IssueService.IssueService;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const workspaceFiles = yield* WorkspaceFileSystem.WorkspaceFileSystem;

  const findProject = (name: string) =>
    coordinator.findProject({ name }).pipe(
      Effect.catchTags({
        // A reason without a cause is a sentence about the name, for the caller to hear.
        ProjectCoordinatorError: (error) =>
          Effect.fail(error.cause === undefined ? refuse(error.reason) : error),
      }),
    );

  const searchThreads: CallLookups["Service"]["searchThreads"] = Effect.fn(
    "CallLookups.searchThreads",
  )(function* ({ query, project }) {
    const wanted = query.trim().slice(0, THREAD_SEARCH_QUERY_MAX_LENGTH);
    if (wanted.length < 2) return yield* refuse("Say at least two letters to search for.");
    const scope =
      project === undefined || project.trim() === "" ? undefined : yield* findProject(project);
    const { matches } = yield* threadSearch.searchThreads({
      query: wanted,
      limit: 50,
      projectId: scope?.id,
    });
    const shown = matches.slice(0, CALL_LOOKUP_LIMITS.threads);
    const shells = yield* projects.listShells({
      projectIds: [...new Set(shown.map((match) => match.projectId))],
    });
    const titles = new Map(shells.map((shell) => [shell.id, shell.title]));
    return {
      matches: shown.map((match) => ({
        project: titles.get(match.projectId) ?? "Unknown project",
        thread: clip(match.title, 100),
        snippet: match.snippet === undefined ? null : clip(match.snippet, 160),
      })),
      more: matches.length - shown.length,
    };
  }, answer("I could not search the threads."));

  const pullRequests: CallLookups["Service"]["pullRequests"] = Effect.fn(
    "CallLookups.pullRequests",
  )(function* ({ project }) {
    const shell = yield* findProject(project);
    if (!(yield* pullRequestService.servesProject(shell.id))) {
      return yield* refuse(`"${shell.title}" is not on a forge T3 Code reads.`);
    }
    const listed = yield* pullRequestService.list({
      projectId: shell.id,
      state: "open",
      involvement: "all",
      limit: 50,
    });
    const failure = listed.errors[0];
    if (listed.entries.length === 0 && failure !== undefined) {
      return yield* refuse(clip(failure.message, 200));
    }
    const shown = listed.entries.slice(0, CALL_LOOKUP_LIMITS.pullRequests);
    return {
      project: shell.title,
      pullRequests: shown.map((entry) => ({
        number: entry.number,
        title: clip(entry.title, 100),
        author: entry.author?.login ?? null,
        draft: entry.isDraft,
        review: entry.reviewDecision ?? null,
        checks: entry.checksState ?? null,
      })),
      more: listed.entries.length - shown.length,
    };
  }, answer("I could not read the pull requests."));

  const issues: CallLookups["Service"]["issues"] = Effect.fn("CallLookups.issues")(function* ({
    project,
    query,
  }) {
    const shell = yield* findProject(project);
    const wanted = query?.trim().slice(0, 200) ?? "";
    const listed = yield* issueService.list({
      projectId: shell.id,
      state: "open",
      limit: 50,
      ...(wanted === "" ? {} : { query: wanted }),
    });
    const failure = listed.errors[0];
    if (listed.entries.length === 0 && failure !== undefined) {
      return yield* refuse(clip(failure.message, 200));
    }
    const shown = listed.entries.slice(0, CALL_LOOKUP_LIMITS.issues);
    return {
      project: shell.title,
      issues: shown.map((entry) => ({
        key: entry.displayKey,
        title: clip(entry.title, 100),
        state: entry.state.name,
      })),
      more: listed.entries.length - shown.length,
    };
  }, answer("I could not read the issues."));

  const searchCode: CallLookups["Service"]["searchCode"] = Effect.fn("CallLookups.searchCode")(
    function* ({ project, query }) {
      const wanted = query.trim().slice(0, PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH);
      if (wanted === "") return yield* refuse("Say the text to search for.");
      const shell = yield* findProject(project);
      const found = yield* workspaceEntries.searchContents({
        cwd: shell.workspaceRoot,
        query: wanted,
        limit: CALL_LOOKUP_LIMITS.codeMatches,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      return {
        project: shell.title,
        matches: found.matches.map((match) =>
          clip(`${match.path}:${match.lineNumber}: ${match.lineContent.trim()}`, 120),
        ),
        truncated: found.truncated,
      };
    },
    answer("I could not search the code."),
  );

  const readFile: CallLookups["Service"]["readFile"] = Effect.fn("CallLookups.readFile")(
    function* ({ project, path, fromLine }) {
      const wanted = path.trim();
      if (wanted === "") return yield* refuse("Say which file to read.");
      if (!relativeInside(wanted)) {
        return yield* refuse("I can only read files inside the project's folder.");
      }
      const shell = yield* findProject(project);
      const read = yield* workspaceFiles
        .readFile({ cwd: shell.workspaceRoot, relativePath: wanted })
        .pipe(
          Effect.catchTags({
            WorkspacePathOutsideRootError: () =>
              Effect.fail(refuse("I can only read files inside the project's folder.")),
            WorkspaceFilePathEscapeError: () =>
              Effect.fail(refuse("I can only read files inside the project's folder.")),
            WorkspaceBinaryFileError: () => Effect.fail(refuse(`${wanted} is not a text file.`)),
            WorkspacePathNotFileError: () => Effect.fail(refuse(`${wanted} is not a file.`)),
            WorkspaceFileSystemOperationError: (error) =>
              Effect.fail(
                error.operation === "realpath-target"
                  ? refuse(`There is no file ${wanted} in "${shell.title}".`)
                  : error,
              ),
          }),
        );
      if (read.truncated) return yield* refuse(`${wanted} is too large to read on a call.`);
      const lines = read.contents.split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      const totalLines = lines.length;
      const first = Math.max(1, Math.floor(fromLine ?? 1));
      if (first > Math.max(totalLines, 1)) {
        return yield* refuse(`${wanted} has only ${totalLines} lines.`);
      }
      const page: Array<string> = [];
      let characters = 0;
      for (const line of lines.slice(first - 1, first - 1 + CALL_LOOKUP_LIMITS.fileLines)) {
        const shown = clip(line, 300);
        if (page.length > 0 && characters + shown.length > CALL_LOOKUP_LIMITS.fileCharacters) break;
        page.push(shown);
        characters += shown.length + 1;
      }
      const toLine = first + page.length - 1;
      return {
        project: shell.title,
        path: read.relativePath,
        fromLine: first,
        toLine,
        totalLines,
        nextLine: toLine < totalLines ? toLine + 1 : null,
        text: page.join("\n"),
      };
    },
    answer("I could not read that file."),
  );

  return CallLookups.of({ searchThreads, pullRequests, issues, searchCode, readFile });
});

export const layer = Layer.effect(CallLookups, make);

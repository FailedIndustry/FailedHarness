import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IssueService from "../issue/IssueService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProjectCoordinator from "../project/ProjectCoordinator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as CallLookups from "./CallLookups.ts";

const GLUT = ProjectId.make("glut");
const TOOLS = ProjectId.make("tools");
const ROOT = "/projects/glutworks";
const TITLES = new Map([
  [GLUT, "GlutWorks"],
  [TOOLS, "GlutTools"],
]);

const longLines = (count: number, width: number) =>
  Array.from({ length: count }, (_, index) => `${index + 1}`.padEnd(width, "x")).join("\n");

const FILES: Record<string, string> = {
  "README.md": "# GlutWorks\n\nBakes bread.\n",
  "src/long.ts": `${longLines(400, 3)}\n`,
  "src/wide.ts": longLines(150, 100),
  "src/huge.bin": "",
};

const harness = (reads: Array<string>) =>
  CallLookups.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        // Matching names is ProjectCoordinator's, tested there; this stands in with its answers.
        Layer.mock(ProjectCoordinator.ProjectCoordinator)({
          findProject: ({ name }) => {
            if (name === "broken")
              return Effect.fail(
                new ProjectCoordinator.ProjectCoordinatorError({
                  reason: "Could not read the projects.",
                  cause: new Error("database locked"),
                }),
              );
            const matches = [...TITLES].filter(([, title]) =>
              title.toLowerCase().includes(name.toLowerCase()),
            );
            if (matches.length === 1) {
              const [id, title] = matches[0]!;
              return Effect.succeed({ id, title, workspaceRoot: ROOT } as never);
            }
            return Effect.fail(
              new ProjectCoordinator.ProjectCoordinatorError({
                reason:
                  matches.length > 1
                    ? `"${name}" could be "GlutWorks" or "GlutTools". Ask which one.`
                    : `No project is called "${name}".`,
              }),
            );
          },
        }),
        Layer.mock(ProjectService.ProjectService)({
          listShells: (options) =>
            Effect.succeed(
              [...TITLES]
                .filter(([id]) => options?.projectIds?.includes(id) ?? true)
                .map(([id, title]) => ({ id, title }) as never),
            ),
        }),
        Layer.mock(ThreadSearch.ThreadSearch)({
          searchThreads: (input) =>
            Effect.succeed({
              matches: Array.from({ length: 14 }, (_, index) => ({
                threadId: ThreadId.make(`thread-${index}`),
                projectId: input.projectId ?? (index % 2 === 0 ? GLUT : TOOLS),
                title: index === 0 ? "T".repeat(300) : `Invoice export ${index}`,
                source: index === 0 ? ("title" as const) : ("user" as const),
                ...(index === 0 ? {} : { snippet: `…the ${input.query} total is wrong…` }),
              })),
            }),
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          pollsChecks: () => false,
          servesProject: (projectId) => Effect.succeed(projectId === GLUT),
          list: () =>
            Effect.succeed({
              entries: Array.from({ length: 17 }, (_, index) => ({
                number: index + 1,
                title: `Pull request ${index + 1}`,
                author: index === 0 ? null : { login: "reid", name: null, avatarUrl: null },
                isDraft: index === 1,
                reviewDecision: index === 0 ? undefined : "approved",
                checksState: index === 0 ? undefined : "passing",
              })),
              errors: [],
            } as never),
        }),
        Layer.mock(IssueService.IssueService)({
          list: (input) =>
            Effect.succeed(
              (input.query === "nothing"
                ? {
                    entries: [],
                    errors: [{ projectId: GLUT, message: "GitHub is not signed in." }],
                  }
                : {
                    entries: [
                      {
                        displayKey: "#7",
                        title: `Crust is soggy (${input.query ?? "all"})`,
                        state: { category: "open", name: "open" },
                      },
                    ],
                    errors: [],
                  }) as never,
            ),
        }),
        Layer.mock(WorkspaceEntries.WorkspaceEntries)({
          searchContents: (input) =>
            Effect.succeed({
              matches: [
                {
                  path: "src/bread.ts",
                  lineNumber: 12,
                  lineContent: `    const ${input.query} = 1;`,
                  matchRanges: [],
                },
                {
                  path: "src/wide.ts",
                  lineNumber: 3,
                  lineContent: `${input.query}${"y".repeat(500)}`,
                  matchRanges: [],
                },
              ],
              truncated: true,
            }),
        }),
        Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({
          readFile: (input) =>
            Effect.suspend(() => {
              reads.push(input.relativePath);
              if (input.relativePath === "link-out")
                return Effect.fail(
                  new WorkspaceFileSystem.WorkspaceFilePathEscapeError({
                    workspaceRoot: input.cwd,
                    relativePath: input.relativePath,
                    resolvedWorkspaceRoot: ROOT,
                    resolvedPath: "/etc/passwd",
                  }),
                );
              const contents = FILES[input.relativePath];
              if (contents === undefined) return Effect.die(new Error("unexpected read"));
              return Effect.succeed({
                relativePath: input.relativePath,
                contents,
                byteLength: contents.length,
                truncated: input.relativePath === "src/huge.bin",
              });
            }),
        }),
      ),
    ),
  );

describe("CallLookups", () => {
  it.effect("finds threads across projects, clipped and capped, and in one project", () =>
    Effect.gen(function* () {
      const lookups = yield* CallLookups.CallLookups;
      const across = yield* lookups.searchThreads({ query: " invoice " });
      expect(across).toMatchObject({ more: 4 });
      if (!("matches" in across)) return expect.fail("expected matches");
      expect(across.matches).toHaveLength(10);
      expect(across.matches[0]).toMatchObject({ project: "GlutWorks", snippet: null });
      expect(across.matches[0]!.thread).toHaveLength(100);
      expect(across.matches[1]).toEqual({
        project: "GlutTools",
        thread: "Invoice export 1",
        snippet: "…the invoice total is wrong…",
      });

      const scoped = yield* lookups.searchThreads({ query: "invoice", project: "works" });
      if (!("matches" in scoped)) return expect.fail("expected matches");
      expect(scoped.matches.every((match) => match.project === "GlutWorks")).toBe(true);

      expect(yield* lookups.searchThreads({ query: "x" })).toEqual({
        error: "Say at least two letters to search for.",
      });
    }).pipe(Effect.provide(harness([]))),
  );

  it.effect("answers an unknown, ambiguous or unreadable project with a sentence", () =>
    Effect.gen(function* () {
      const lookups = yield* CallLookups.CallLookups;
      expect(yield* lookups.pullRequests({ project: "rye" })).toEqual({
        error: 'No project is called "rye".',
      });
      expect(yield* lookups.issues({ project: "glut" })).toEqual({
        error: '"glut" could be "GlutWorks" or "GlutTools". Ask which one.',
      });
      expect(yield* lookups.searchThreads({ query: "invoice", project: "glut" })).toEqual({
        error: '"glut" could be "GlutWorks" or "GlutTools". Ask which one.',
      });
      expect(yield* lookups.searchCode({ project: "broken", query: "loaf" })).toEqual({
        error: "I could not search the code.",
      });
      expect(yield* lookups.readFile({ project: "works", path: "missing.ts" })).toEqual({
        error: "I could not read that file.",
      });
    }).pipe(Effect.provide(harness([]))),
  );

  it.effect("lists a project's open pull requests and issues", () =>
    Effect.gen(function* () {
      const lookups = yield* CallLookups.CallLookups;
      const pulls = yield* lookups.pullRequests({ project: "works" });
      expect(pulls).toMatchObject({ project: "GlutWorks", more: 2 });
      if (!("pullRequests" in pulls)) return expect.fail("expected pull requests");
      expect(pulls.pullRequests).toHaveLength(15);
      expect(pulls.pullRequests.slice(0, 2)).toEqual([
        {
          number: 1,
          title: "Pull request 1",
          author: null,
          draft: false,
          review: null,
          checks: null,
        },
        {
          number: 2,
          title: "Pull request 2",
          author: "reid",
          draft: true,
          review: "approved",
          checks: "passing",
        },
      ]);
      expect(yield* lookups.pullRequests({ project: "tools" })).toEqual({
        error: '"GlutTools" is not on a forge T3 Code reads.',
      });

      expect(yield* lookups.issues({ project: "works", query: " crust " })).toEqual({
        project: "GlutWorks",
        issues: [{ key: "#7", title: "Crust is soggy (crust)", state: "open" }],
        more: 0,
      });
      expect(yield* lookups.issues({ project: "works", query: "nothing" })).toEqual({
        error: "GitHub is not signed in.",
      });
    }).pipe(Effect.provide(harness([]))),
  );

  it.effect("searches code as path:line: text, clipping long lines", () =>
    Effect.gen(function* () {
      const lookups = yield* CallLookups.CallLookups;
      const found = yield* lookups.searchCode({ project: "works", query: "loaf" });
      expect(found).toMatchObject({
        project: "GlutWorks",
        truncated: true,
        matches: [
          "src/bread.ts:12: const loaf = 1;",
          expect.stringMatching(/^src\/wide.ts:3: loaf/),
        ],
      });
      if (!("matches" in found)) return expect.fail("expected matches");
      expect(found.matches[1]).toHaveLength(120);
    }).pipe(Effect.provide(harness([]))),
  );

  it.effect("reads a file in pages and refuses anything outside the project", () => {
    const reads: Array<string> = [];
    return Effect.gen(function* () {
      const lookups = yield* CallLookups.CallLookups;
      expect(yield* lookups.readFile({ project: "works", path: "README.md" })).toEqual({
        project: "GlutWorks",
        path: "README.md",
        fromLine: 1,
        toLine: 3,
        totalLines: 3,
        nextLine: null,
        text: "# GlutWorks\n\nBakes bread.",
      });

      const first = yield* lookups.readFile({ project: "works", path: "src/long.ts" });
      expect(first).toMatchObject({ fromLine: 1, toLine: 150, totalLines: 400, nextLine: 151 });
      const last = yield* lookups.readFile({
        project: "works",
        path: "src/long.ts",
        fromLine: 391,
      });
      expect(last).toMatchObject({ fromLine: 391, toLine: 400, nextLine: null });
      if (!("text" in last)) return expect.fail("expected text");
      expect(last.text.split("\n")[0]).toBe("391");
      expect(
        yield* lookups.readFile({ project: "works", path: "src/long.ts", fromLine: 401 }),
      ).toEqual({ error: "src/long.ts has only 400 lines." });

      const wide = yield* lookups.readFile({ project: "works", path: "src/wide.ts" });
      if (!("text" in wide)) return expect.fail("expected text");
      expect(wide.toLine).toBeLessThan(150);
      expect(wide.text.length).toBeLessThanOrEqual(4_000);
      expect(wide.nextLine).toBe(wide.toLine + 1);

      expect(yield* lookups.readFile({ project: "works", path: "src/huge.bin" })).toEqual({
        error: "src/huge.bin is too large to read on a call.",
      });

      const outside = "I can only read files inside the project's folder.";
      for (const path of ["/etc/passwd", "~/.ssh/id_rsa", "C:\\Windows", "src/../../secret"]) {
        expect(yield* lookups.readFile({ project: "works", path })).toEqual({ error: outside });
      }
      expect(yield* lookups.readFile({ project: "works", path: "link-out" })).toEqual({
        error: outside,
      });
      expect(reads).not.toContain("/etc/passwd");
      expect(reads).not.toContain("src/../../secret");
    }).pipe(Effect.provide(harness(reads)));
  });
});

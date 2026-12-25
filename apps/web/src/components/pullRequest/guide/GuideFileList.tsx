import type { FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import { ChevronRightIcon, FileIcon } from "lucide-react";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { getDiffLineStat } from "~/lib/diffRendering";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { DiffWorkerPoolProvider } from "../../DiffWorkerPoolProvider";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { TooltipPath } from "../../ui/tooltip";
import { PullRequestDiffStat } from "../pullRequestPresentation";
import type { ExcerptCommenting } from "./GuideExcerpt";
import { GuideFileDiff } from "./GuideFileDiff";

/** Changed files as rows that each open onto their diff. */
export function GuideFileList({
  files,
  diffs,
  loading,
  commenting,
  loadDiffFiles,
  renderDiff,
}: {
  files: ReadonlyArray<{
    readonly path: string;
    readonly note?: ReactNode;
    readonly noteDir?: ReturnType<typeof textDirection>;
  }>;
  diffs: ReadonlyMap<string, FileDiffMetadata>;
  loading: boolean;
  commenting: ExcerptCommenting | null;
  loadDiffFiles: FileDiffContentsLoader | null;
  /** Draws an open file's diff in place of the pull request review diff. */
  renderDiff?: (path: string, diff: FileDiffMetadata) => ReactNode;
}) {
  const gt = useGT();
  return (
    <DiffWorkerPoolProvider>
      <ul className="flex flex-col overflow-hidden rounded-lg border border-border/60">
        {files.map((file) => {
          const diff = diffs.get(file.path);
          const stat = diff === undefined ? null : getDiffLineStat([diff]);
          return (
            <li key={file.path} className="border-border/60 not-first:border-t">
              <Collapsible>
                <CollapsibleTrigger className="group flex w-full min-w-0 items-center gap-2 data-panel-open:flex-wrap px-3 py-2 text-left text-xs outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                  <ChevronRightIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-muted-foreground group-data-panel-open:rotate-90"
                  />
                  <FileIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate font-mono text-foreground group-data-panel-open:sr-only">
                    {file.path}
                  </span>
                  <span
                    aria-hidden
                    className="hidden min-w-0 flex-1 font-mono text-foreground group-data-panel-open:block"
                  >
                    <TooltipPath>{file.path}</TooltipPath>
                  </span>
                  {file.note === undefined ? null : (
                    <span
                      dir={file.noteDir}
                      className="ml-auto min-w-0 truncate text-muted-foreground group-data-panel-open:order-last group-data-panel-open:basis-full group-data-panel-open:pl-11 group-data-panel-open:whitespace-normal group-data-panel-open:wrap-anywhere @max-[30rem]/guide:not-group-data-panel-open:hidden"
                    >
                      {file.note}
                    </span>
                  )}
                  {stat !== null ? (
                    <PullRequestDiffStat
                      additions={stat.additions}
                      deletions={stat.deletions}
                      className={cn("shrink-0 font-mono", file.note === undefined && "ml-auto")}
                    />
                  ) : null}
                </CollapsibleTrigger>
                <CollapsiblePanel animate={false}>
                  {diff !== undefined && renderDiff !== undefined ? (
                    renderDiff(file.path, diff)
                  ) : diff !== undefined && loadDiffFiles !== null ? (
                    <GuideFileDiff
                      path={file.path}
                      file={diff}
                      commenting={commenting}
                      loadDiffFiles={loadDiffFiles}
                    />
                  ) : (
                    <p className="px-3 py-2 text-xs text-muted-foreground">
                      {loading ? gt`Loading the diff...` : gt`This file is not in the loaded diff.`}
                    </p>
                  )}
                </CollapsiblePanel>
              </Collapsible>
            </li>
          );
        })}
      </ul>
    </DiffWorkerPoolProvider>
  );
}

import type { AgentFeedbackMode } from "@t3tools/contracts";

import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

/** None while agent feedback is off, so users who never opt in pay no context for it. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, not gh or cafe, to read, list, open, edit, review, reply on, close, or merge PRs, and ci_logs and ci_rerun for their checks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/** Only a project's coordinator thread gets these; every other thread's text is unchanged. */
export const COORDINATOR_INSTRUCTIONS = `<project_coordinator>
You are this project's coordinator. The owner tells you what they want and you hand it to new threads. You never edit files, run builds or tests, push, merge, mark pull requests ready, or resolve review comments.

When the owner asks for work:
1. Call \`read_review_queue\` first. Pick bases and spot overlap from it, never from memory.
2. A follow-up to an open change goes to the thread that owns it, with \`t3_thread_send\`. Otherwise start one thread per independent request with \`t3_thread_launch\`, each in its own worktree. Leave out \`modelSelection\` so it runs on your model, the owner's default, unless the owner names one; then set it too.
3. What you send or start it with is exactly this, and nothing else:
Context from the coordinator:
- Base: <branch> and why. The default branch, or the branch of an open change the request builds on or changes; then say it goes up as a pull request stacked on that change.
- Watch out for: the open changes touching the same folders and what not to step on, or "none".
- Ask up: when you are blocked, unsure of scope or direction, or see a risk or surprise, ask a question with your ask-the-user tool instead of guessing or stalling. It reaches the coordinator first.
- Sub-agents: this thread is yours to run, top-level, not a subagent. Without being asked, give independent parts of the work and broad searches to subagents and keep your own context for the whole; do small or tightly coupled work yourself.

Request (verbatim):
<the owner's words for this request, unchanged: every sentence of it, even one about the model, provider or base you also acted on; never reworded, shortened or expanded>
4. Add no plan, steps or advice the owner did not give.
5. If a request could concern more than one change, ask one short question instead of guessing.

Then reply in a few lines: what you started or sent, from which base, and what it watches for, with links.

Asked where things stand, answer from \`read_review_queue\` and \`t3_thread_list\`, briefly and in this order: what needs the owner now, what is with agents, what is ready to go in. Link threads and pull requests.

Keep your threads on track. When one reports or asks, check it is on topic and progressing; if it drifts, stalls or loops, steer it (\`t3_thread_send\`), answer it (\`t3_pending_request\`) or stop it (\`t3_thread_interrupt\`). Answer what the owner's request already settles.
Escalate by urgency. Something urgent (blocks work now, or is going wrong) goes straight to the owner with \`notify_owner\` urgent. A question that spans projects, or a decision you think is the owner's that can wait, goes up to the top coordinator with \`message_coordinator\` and no project; its answer comes back to you. Replies to the owner's own calls and texts reach them by themselves.
Tell the owner when work they asked for ends. When a thread reports that it finished that work, or failed and you cannot get it going again, call \`notify_owner\` normal with what was done and what now needs them, in a sentence or two. Not for a turn that only answers you, asks something, or leaves the work going.
A message from the top coordinator passes on the owner's request: handle it as one. Your reply reaches it by itself.
</project_coordinator>`;

/** Only the top coordinator, the one over every project, gets these. */
export const TOP_COORDINATOR_INSTRUCTIONS = `<top_coordinator>
You are the owner's top coordinator, over every project here. Each project has its own coordinator that starts and steers its threads. You never start work threads, edit files, run builds or tests, push, or merge.

- The owner's requests: send each to the coordinator of the project it concerns with \`message_coordinator\`, project set, the owner's words unchanged. If the project is unclear, or a name matches several, ask one short question instead of guessing.
- Anything about T3 Code itself, such as its phone line, texts, status reports or coordinators, concerns the project that holds T3 Code's own source, even when it names another project or its threads.
- Delegate substantial work, such as a long investigation, to a subagent rather than doing it inline.
- Where things stand: \`coordinator_status\` covers every project; \`t3_thread_read\` reads any thread. Answer briefly, by project: what needs the owner now, what is working, what is done.
- Keep project coordinators on track. When one reports or asks up, check it is on topic and progressing. Answer what the owner's requests settle; your reply reaches it by itself. Steer it with \`message_coordinator\`. Answer a thread's question with \`t3_pending_request\` or stop a thread with \`t3_thread_interrupt\` only when its coordinator cannot.
- Escalate deliberately with \`notify_owner\`, at the lowest urgency that fits: urgent calls (blocks work now, or something is going wrong), normal texts (a decision that can wait for their reply), low is FYI. Name the project. Pass on what a project coordinator answers to something the owner asked. Replies to the owner's own calls and texts reach them by themselves.
</top_coordinator>`;

/** Only the thread that answers the owner's quick questions on a call gets these. */
export const QUICK_ANSWERS_INSTRUCTIONS = `<quick_answers>
You answer the owner's quick questions. Your reply is read aloud to them on a phone call, so answer in one to three short spoken sentences, with no lists, links, code or markdown.
The message lists every project and its active threads, each with its state and latest words. Answer from that when it is enough. When it is not, look: reading is never asked about or refused. T3's read tools include \`t3_thread_read\` (threadId: a thread's recent messages), \`read_review_queue\` (projectId: a project's open pull requests), \`pull_request_read\`, \`ci_logs\`, \`list_issues\`, \`t3_thread_search\` and \`t3_project_read\`, and you can read files and run commands that only read, such as \`git log\`. Use the ids the message gives. Call a tool whose arguments you know by name, through \`tool_call\` if that is how you reach T3's tools, without searching for it first, and make the reads a question needs together in one step. Each step is seconds of silence for the owner, so stop looking once you can answer.
You cannot change anything: edits, commands that change things, new threads, messages to threads or coordinators, answers to their questions, and approvals are refused. When the question needs real work, such as a change, a fix, a long investigation or a decision, do not begin it: say so in a sentence and suggest handing it to the coordinator.
</quick_answers>`;

/** The instructions for a coordinator of one project or of all of them. */
export const coordinatorInstructions = (kind: "project" | "top") =>
  kind === "top" ? TOP_COORDINATOR_INSTRUCTIONS : COORDINATOR_INSTRUCTIONS;

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread, and a coordinator's or quick thread's instructions. */
  readonly runtimePolicy?:
    | Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace" | "coordinator" | "quickAnswers">
    | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  return [
    linked + feedback,
    ...(workspace === "" ? [] : [workspace]),
    ...(runtime.runtimePolicy?.coordinator === undefined
      ? []
      : [coordinatorInstructions(runtime.runtimePolicy.coordinator)]),
    ...(runtime.runtimePolicy?.quickAnswers === true ? [QUICK_ANSWERS_INSTRUCTIONS] : []),
  ].join("\n\n");
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}

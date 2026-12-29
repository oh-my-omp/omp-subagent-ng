import { registerToolTopics, type ToolTopicDoc, toDocTopics } from "../../omomp-shared/internal-url.ts";

export const LIMITS_TOPIC_BODY = `# Prerequisites, unsupported fields and source errors

- Companion to native \`task\`: children keep \`task\` result delivery (\`agent://<id>\`), \`wait\`, \`effort\`, \`outputSchema\`, and \`schemaMode\`, while replicating the source's exact system prompt, tools, and cached prefix.
- \`from\`: pass a child id (\`agent://<id>\`) to fork that child, or \`from: "self"\` (or omit \`from\` outside \`swarm:orchestrator\`) to fork your own conversation. \`swarm:orchestrator\` requires an explicit \`from\` on every item. Forked children keep the source agent's tools and \`strictTools\` policy (and whether it counts as read-only: only a read-only child may use \`workspace: "shared"\` where isolation is available).
- Requires background jobs, the native \`task\` tool, batch mode and a persisted session; a missing prerequisite is named in the error.
- At \`task.maxRecursionDepth\`: when the caller's own \`taskDepth\` has reached the cap, \`fork_task\` returns a tool error before staging anything. A child that starts at the cap runs without \`task\`: the host does not register it there, and the child is reminded that it is not available.
- A child keeps the source's tool list and hands in its result through \`yield\`. When that list does not declare \`yield\` and the child's model is neither an \`antigravity\` model nor known to call a tool its list does not declare, the call is refused before dispatch: use \`task\` instead, or fork a source that declares \`yield\`, such as a subagent. \`agent: "agy"\` is refused until the user binds the \`@omp-antigravity-bridge\` role to an \`antigravity/…\` model in \`/model\`.
- Inherited size: a source whose context holds 55% or more of its own auto-compact limit is shaken before the child starts, whatever the item's \`shake\` says, and the result notes \`shake forced because …\`; that child gives up the source's cached prefix. A source with auto-compaction off is never forced. No item checks the source's cost.
- Not fork fields: \`steps\`, \`solutionSpace\`, \`model\`, \`tools\`. \`steps\` is the host \`task\` item's alternative to \`task\` (a host item takes one of the two, never both); a fork item takes one \`task\`, so put every step's instructions into that \`task\`, in order.
- Source errors before dispatch name an unregistered source, a parked source OMP kept no request for (wake it with \`write agent://<id>\`, then fork) or whose transcript moved past that request, a source in another thread that did not answer (retry), a source that has sent no request in this process, an unknown, disabled or internal \`agent\`, a source with no persisted transcript, or a source whose transcript holds no record of the system prompt and tools it was sent with (retry after its next model response).
- \`isolated_from_caller\` starts from your checkout: uncommitted changes the \`from\` agent made in a worktree of its own are not in the child's.
- In isolated children, absolute paths from the copied conversation point to another checkout: use the same repository-relative paths in the child's own checkout.
- Children replay an in-process request snapshot; same-process idle/park follow-ups are supported, while cold revival after restart fails before provider dispatch (create a fresh fork instead).
- From an eval cell, \`await tool.fork_task(...)\` dispatches the same forks and returns once spawned; results arrive in the conversation, not in the cell.
`;

export const FORK_TASK_TOPICS: readonly ToolTopicDoc[] = [
	{
		tool: "fork_task",
		topic: "limits",
		title: "Prerequisites, unsupported fields and source errors",
		when: "before using `from` or `workspace`, or when `fork_task` refuses to start",
		body: LIMITS_TOPIC_BODY,
	},
];

export const docTopics: () => Readonly<Record<string, string>> = toDocTopics(FORK_TASK_TOPICS);

export function registerForkTaskTopics(): void {
	registerToolTopics("omp-subagent-ng", FORK_TASK_TOPICS);
}

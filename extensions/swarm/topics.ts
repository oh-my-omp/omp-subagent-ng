import { registerToolTopics, type ToolTopicDoc, toDocTopics } from "../../omomp-shared/internal-url.ts";

export const DESCRIPTION = `Hand a goal that needs subagents to a swarm orchestrator that plans, runs and checks them.

Topics — read the one a call needs before making it:
- \`help://subagent_swarm/brief\` — before the first call: what each field is for, how multi-orchestrator conflict checks work, and how to follow or message a running orchestrator`;

export const MESSAGE_DESCRIPTION = `Send a typed message to a running swarm orchestrator that this session started.

Topics — read the one a call needs before making it:
- \`help://swarm_message/rules\` — before the first message: which kind fits, whom you can address, and what a message cannot ask`;

const BRIEF = `# Briefing an orchestrator

Your own \`task\` tool and this one work side by side: start a few subagents yourself with \`task\` when you want to read their results directly, and hand over a goal here when it needs planning, several rounds or checking. You talk with the user; the orchestrator does the orchestrating. It plans the goal, runs and checks subagents itself, and returns the deliverable. It decides how many subagents to run, which models, what each reads, what is forked and what is checked. Brief it with what it needs to balance cost against correctness, not with a plan: never name a number of subagents, never split the work for it, and never tell it to take over implementation edits itself.

## Fields

- \`goal\`, \`request\`, \`deliverable\`: the intent. \`request\` quotes the user's task-shaping words verbatim (goals, scope, constraints, technical feedback) so the orchestrator reads the intent first-hand — never paste emotional venting, meta-reprimands about your own mistakes, or harness/system nudges into \`request\`. \`deliverable\` names the form and place of the result.
- \`aspects\`: every angle the result must cover. Each one may become many small assignments; none is dropped.
- \`known\`: what this conversation has already established, each with its source. The orchestrator does not redo it.
- \`difficulty\`, \`hardPart\`: how open the problem is, and what is likely to mislead. They guide which child models hold each assignment (the orchestrator itself stays at full orchestration reasoning).
- \`stakes\`, \`verify\`: what a wrong result costs, and what can check a result by running it. They decide how much checking the work gets. With \`changes: "files"\` and a \`verify\` other than \`none\`, the orchestrator cannot hand back a result until a command run with \`sh\` in a \`flow\` has exited 0 on the checkout exactly as it stands at its final \`yield\`; it ends with a \`yield\` \`error\` instead when the check cannot run. So name a command it can run in this checkout.
- \`surface\`, \`shared\`: how large the work is, and what every part must read first. They give the orchestrator the scope and shared prerequisites so it can probe first, size slices from observed results, and choose between fresh \`task\` sessions, \`fork_task\`, or an incremental \`flow\`.
- \`changes\`: read-only work, or edits to the checkout.
- \`paths\`: with \`changes: "files"\`, the files or directories the work will change. They give the orchestrator its scope, and the conflict check shows them to running orchestrators. Nothing locks them: workers edit in their own worktrees, and an edit of yours to the same lines makes the hand-back a merge conflict, so leave those files alone until the job settles.
- \`constraints\`: the user's rules for this work.

## Multiple orchestrators & conflict check

- Multiple orchestrators may run concurrently when their scopes do not collide (for example, disjoint surfaces or an independent read-only review alongside an implementation swarm).
- When you call \`subagent_swarm\` while earlier orchestrators are still running, every running orchestrator is probed out-of-band (without interrupting its turn or polluting its transcript):
  - If all alive orchestrators answer \`UNRELATED\`, the new orchestrator starts immediately.
  - If one or more answer \`RELATED\`, no new orchestrator starts; you receive every reporting orchestrator's current work and conflict reason so you can reconsider (send a typed \`swarm_message\`, narrow the brief, wait, or stop the conflicting orchestrator).
  - If a probe times out, errors or gets an off-format reply while that orchestrator's session and job are still running, no new orchestrator starts and nothing is stopped: the report marks it \`probe_busy_or_uncertain\`, so you wait for its result or stop it explicitly with \`swarm_message\` kind \`stop\`.
  - Only an orchestrator whose session or job is gone or already settled is stopped during the check, and the start message names it.

## While it runs

- The call returns the orchestrator's id at once; its result arrives later as a follow-up.
- The orchestrator's subagents report to it, not to you. Never message a grandchild (\`agent://<id>.<child>\`) directly.
- \`history://<id>\` shows what it has done and dispatched, \`agent://<id>\` its latest output, \`proc://\` what runs.
- Use \`swarm_message\` with an explicit \`kind\` (\`answer\`, \`scope_change\`, \`fact\`, \`check_in\`, \`wrap_up\`, or \`stop\`) instead of free-form \`write agent://<id>\`. When an orchestrator appears quiet or slow on a straggler, send \`check_in\` to wake it for inspection or \`wrap_up\` to collect verified results instead of waiting indefinitely or discarding work with \`stop\`.
- After an orchestrator yields its result, do not revive it with messages — start a new \`subagent_swarm\` call for follow-up work.

## Model

The orchestrator runs on the model set for \`swarm:orchestrator\` in \`task.agentModelOverrides\`, else on your model. It and every subagent below it use only models listed in \`task.perCallModelAllow\`: when the orchestrator's model is not listed, the call is refused with the setting to change.`;

const RULES = `# Messaging a running orchestrator

Every message declares a \`kind\`; what each kind carries is on the \`kind\` field. For an orchestrator that seems quiet or slow on a straggler, send \`check_in\` to wake it for inspection, or \`wrap_up\` to collect the results it has verified instead of waiting; send \`stop\` only when its remaining work should be discarded.

Limits:

- Address only a running orchestrator this session started, by its own id. Never address its children (\`<orch>.<child>\`).
- A finished orchestrator is not revived by a message; start a new \`subagent_swarm\` call for follow-up work.
- A message cannot instruct the orchestrator to edit files itself or to bypass its subagents.`;

const SWARM_TOPICS: readonly ToolTopicDoc[] = [
	{
		tool: "subagent_swarm",
		topic: "brief",
		title: "Briefing an orchestrator, multi-orchestrator conflict checks, and typed messaging",
		when: "before the first call: what each field is for, how conflict checks work, and how to follow or message a running orchestrator",
		body: BRIEF,
	},
];

const MESSAGE_TOPICS: readonly ToolTopicDoc[] = [
	{
		tool: "swarm_message",
		topic: "rules",
		title: "Messaging a running orchestrator",
		when: "before the first message: which kind fits, whom you can address, and what a message cannot ask",
		body: RULES,
	},
];

export const docTopics: () => Readonly<Record<string, string>> = toDocTopics(SWARM_TOPICS);

export const messageDocTopics: () => Readonly<Record<string, string>> = toDocTopics(MESSAGE_TOPICS);

export function registerSwarmTopics(): void {
	registerToolTopics("omp-subagent-ng/swarm", [...SWARM_TOPICS, ...MESSAGE_TOPICS]);
}

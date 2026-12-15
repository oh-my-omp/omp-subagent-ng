import { registerToolTopics, type ToolTopicDoc, toDocTopics } from "../../omomp-shared/internal-url.ts";

export const DESCRIPTION = `Hand a goal that needs subagents to a swarm orchestrator, which plans it, runs and checks subagents itself, and returns the deliverable. Returns its id at once; the result arrives later as a follow-up. Multiple orchestrators may run concurrently when their work is unrelated: before starting a new orchestrator while others are running, this tool probes each running orchestrator out-of-band for overlap/conflict, and returns a conflict report if any claim overlap or a live one cannot answer; it never stops a live orchestrator on its own. Use \`swarm_message\` (never free-form \`write agent://\`) to send typed messages (\`answer\`, \`scope_change\`, \`fact\`, \`check_in\`, \`wrap_up\`, \`stop\`) to a running orchestrator.

Topics — read the one a call needs before making it:
- \`help://subagent_swarm/brief\` — before the first call: what each field is for, how multi-orchestrator conflict checks work, and how to follow or message a running orchestrator`;

export const MESSAGE_DESCRIPTION = `Send a typed message to a currently running swarm orchestrator owned by this session. Every message declares its \`kind\`: \`answer\` (reply to a product/scope question), \`scope_change\` (pass a user-driven scope/constraint update), \`fact\` (share a verified fact with source), \`check_in\` (wake the orchestrator to inspect live children/flow, intervene on stragglers, and report status), \`wrap_up\` (tell the orchestrator to stop waiting on slow/non-essential work and yield verified results; a swarm that changes files first runs its verification on the checkout as it stands), or \`stop\` (cancel the orchestrator immediately). Never addresses grandchildren (\`<orch>.<child>\`), never revives finished orchestrators, and cannot instruct an orchestrator to edit files directly or bypass subagents.`;

const BRIEF = `# Briefing an orchestrator

You talk with the user; the orchestrator does the orchestrating. It decides how many subagents to run, which models, what each reads, what is forked and what is checked. Brief it with what it needs to balance cost against correctness, not with a plan: never name a number of subagents, never split the work for it, and never tell it to take over implementation edits itself.

## Fields

- \`goal\`, \`request\`, \`deliverable\`: the intent. \`request\` quotes the user's task-shaping words verbatim (goals, scope, constraints, technical feedback) so the orchestrator reads the intent first-hand — never paste emotional venting, meta-reprimands about your own mistakes, or harness/system nudges into \`request\`. \`deliverable\` names the form and place of the result.
- \`aspects\`: every angle the result must cover. Each one may become many small assignments; none is dropped.
- \`known\`: what this conversation has already established, each with its source. The orchestrator does not redo it.
- \`difficulty\`, \`hardPart\`: how open the problem is, and what is likely to mislead. They guide which child models hold each assignment (the orchestrator itself stays at full orchestration reasoning).
- \`stakes\`, \`verify\`: what a wrong result costs, and what can check a result by running it. They decide how much checking the work gets. With \`changes: "files"\` and a \`verify\` other than \`none\`, the orchestrator cannot hand back a result until a \`flow\` command box has exited 0 on the checkout exactly as it stands at its final \`yield\`; it ends with a \`yield\` \`error\` instead when the check cannot run. So name a command it can run in this checkout.
- \`surface\`, \`shared\`: how large the work is, and what every part must read first. They give the orchestrator the scope and shared prerequisites so it can probe first, size slices from observed results, and choose between fresh \`task\` sessions, \`fork_task\`, or an incremental \`flow\`.
- \`changes\`: read-only work, or edits to the checkout.
- \`paths\`: with \`changes: "files"\`, the files or directories the work will change. They are leased to the orchestrator while its job runs: your own edits there, and edits by agents outside this swarm, are refused with a \`lease-conflict\` reason until the job settles or you stop it. Inside the swarm, a worker's first edit of a file leases that file to it until its \`yield\`, so siblings sharing the checkout cannot race it.
- \`constraints\`: the user's rules for this work.

## Multiple orchestrators & conflict check

- Multiple orchestrators may run concurrently when their scopes do not collide (for example, disjoint surfaces or an independent read-only review alongside an implementation swarm).
- When you call \`subagent_swarm\` while earlier orchestrators are still running, every running orchestrator is probed out-of-band (without interrupting its turn or polluting its transcript):
  - If all alive orchestrators answer \`UNRELATED\`, the new orchestrator starts immediately.
  - If one or more answer \`RELATED\`, no new orchestrator starts; you receive every reporting orchestrator's current work and conflict reason so you can reconsider (send a typed \`swarm_message\`, narrow the brief, wait, or stop the conflicting orchestrator).
  - If a probe times out, errors or gets an off-format reply while that orchestrator's session and job are still running, no new orchestrator starts and nothing is stopped: the report marks it \`probe_busy_or_uncertain\`, so you wait for its result or stop it explicitly with \`swarm_message\` kind \`stop\`.
  - Only an orchestrator whose session or job is gone or already settled is stopped during the check, and the start message names it.

## While it runs

- The orchestrator's subagents report to it, not to you. Never message a grandchild (\`agent://<id>.<child>\`) directly.
- \`history://<id>\` shows what it has done and dispatched, \`agent://<id>\` its latest output, \`proc://\` what runs.
- Use \`swarm_message\` with an explicit \`kind\` (\`answer\`, \`scope_change\`, \`fact\`, \`check_in\`, \`wrap_up\`, or \`stop\`) instead of free-form \`write agent://<id>\`. When an orchestrator appears quiet or slow on a straggler, send \`check_in\` to wake it for inspection or \`wrap_up\` to collect verified results instead of waiting indefinitely or discarding work with \`stop\`.
- After an orchestrator yields its result, do not revive it with messages — start a new \`subagent_swarm\` call for follow-up work.

## Model

The orchestrator runs on the model set for \`swarm:orchestrator\` in \`task.agentModelOverrides\`, else on your model.`;

const SWARM_TOPICS: readonly ToolTopicDoc[] = [
	{
		tool: "subagent_swarm",
		topic: "brief",
		title: "Briefing an orchestrator, multi-orchestrator conflict checks, and typed messaging",
		when: "before the first call: what each field is for, how conflict checks work, and how to follow or message a running orchestrator",
		body: BRIEF,
	},
];

export const docTopics: () => Readonly<Record<string, string>> = toDocTopics(SWARM_TOPICS);

export function registerSwarmTopics(): void {
	registerToolTopics("omp-subagent-ng/swarm", SWARM_TOPICS);
}

import { registerToolTopics, type ToolTopicDoc, toDocTopics } from "../../omomp-shared/internal-url.ts";

export const DESCRIPTION = `Hand a goal that needs subagents to one orchestrator subagent, which plans it, runs and checks the subagents itself, and returns the deliverable. Returns its id at once; the result arrives later as a follow-up. A session runs one orchestrator at a time: while it runs, give it new goals and changes with \`write agent://<id>\` instead of calling \`subagent_swarm\` again.

Topics — read the one a call needs before making it:
- \`help://subagent_swarm/brief\` — before the first call: what each field is for, and how to follow a running orchestrator`;

const BRIEF = `# Briefing an orchestrator

You talk with the user; the orchestrator does the orchestrating. It decides how many subagents to run, which models, what each reads, what is forked and what is checked. Brief it with what it needs to balance cost against correctness, not with a plan: never name a number of subagents or split the work for it.

## Fields

- \`goal\`, \`request\`, \`deliverable\`: the intent. \`request\` quotes the user's task-shaping words verbatim (goals, scope, constraints, technical feedback) so the orchestrator reads the intent first-hand — never paste emotional venting, meta-reprimands about your own mistakes, or harness/system nudges into \`request\`. \`deliverable\` names the form and place of the result.
- \`aspects\`: every angle the result must cover. Each one may become many small assignments; none is dropped.
- \`known\`: what this conversation has already established, each with its source. The orchestrator does not redo it.
- \`difficulty\`, \`hardPart\`: how open the problem is, and what is likely to mislead. They decide which models hold each assignment.
- \`stakes\`, \`verify\`: what a wrong result costs, and what can check a result by running it. They decide how much checking the work gets.
- \`surface\`, \`shared\`: how large the work is, and what every part must read first. They decide how wide the work fans out and whether the shared reading is done once and forked.
- \`changes\`: read-only work, or edits to the checkout.
- \`constraints\`: the user's rules for this work.

## While it runs

- The orchestrator's subagents report to it, not to you. You are woken once, with its result.
- \`history://<id>\` shows what it has done and dispatched, \`agent://<id>\` its latest output, \`proc://\` what runs. Its subagents' ids start with \`<id>.\`.
- \`write agent://<id>\` sends it a message it reads at its next step. Pass the user's corrections in their own words.
- It may message you (\`agent://parent\`) with a question only the user can answer. Ask the user, then reply with \`write agent://<id>\`.
- A session has one orchestrator at a time; \`subagent_swarm\` is refused while it runs and names it. A new goal or a change while it runs is a message to it; after its result arrives, the next goal is a new call.

## Model

The orchestrator runs on the model set for \`swarm:orchestrator\` in \`task.agentModelOverrides\`, else on your model.`;

const SWARM_TOPICS: readonly ToolTopicDoc[] = [
	{
		tool: "subagent_swarm",
		topic: "brief",
		title: "Briefing an orchestrator and following it",
		when: "before the first call: what each field is for, and how to follow a running orchestrator",
		body: BRIEF,
	},
];

export const docTopics: () => Readonly<Record<string, string>> = toDocTopics(SWARM_TOPICS);

export function registerSwarmTopics(): void {
	registerToolTopics("omp-subagent-ng/swarm", SWARM_TOPICS);
}

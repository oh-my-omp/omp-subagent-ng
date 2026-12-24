import { z } from "@oh-my-pi/omptype/zod";

const DIFFICULTIES = ["routine", "subtle", "open"] as const;
const STAKES = ["explore", "decide", "ship"] as const;
const CHANGES = ["none", "files"] as const;

type Difficulty = (typeof DIFFICULTIES)[number];
type Stakes = (typeof STAKES)[number];
type Changes = (typeof CHANGES)[number];

const text = () => z.string().trim().min(1);

export const paramsSchema = z.object({
	name: text()
		.max(32)
		.optional()
		.describe(
			"Agent id for the orchestrator, CamelCase, at most 32 characters; `Swarm` when omitted. When an earlier agent holds the id, the host appends `-2`, `-3`, and the result names the id it gave.",
		),
	goal: text().describe(
		"The outcome the user wants and what it serves: the decision it informs, the change it makes or the question it settles.",
	),
	request: text().describe(
		"The user's own words that shape the task — technical goals, scope, constraints and product feedback, quoted verbatim. Exclude emotional venting, meta-reprimands about the main agent's own mistakes, and harness/system nudges.",
	),
	deliverable: text().describe(
		"What comes back and in what form: a report (and where to write it, such as `local://audit.md`), changes left in the checkout, a branch or a PR; and what you will do with it.",
	),
	aspects: z
		.array(text())
		.min(1)
		.describe(
			"Every angle or question the result must cover, one per entry. The orchestrator may split an aspect further, never drops one.",
		),
	known: z
		.array(
			z.object({
				fact: text().describe("One fact already established in this conversation."),
				source: text().describe("Where it was established: `path:line`, a command and its output, or the user's words."),
			}),
		)
		.optional()
		.describe("Facts already established, so the orchestrator neither re-establishes nor contradicts them. Omit when there are none."),
	difficulty: z
		.enum(DIFFICULTIES)
		.describe(
			"`routine`: method and place are known, the work is labour. `subtle`: the answer exists but is easy to get wrong (edge cases, wide coupling, misleading names). `open`: the cause or the design is not known yet.",
		),
	hardPart: text()
		.optional()
		.describe("What makes it hard or likely to mislead: a lead already ruled out, a coupling, a flaky reproduction."),
	stakes: z
		.enum(STAKES)
		.describe(
			"What a wrong result costs. `explore`: it informs a next step that is checked anyway. `decide`: the user decides on it. `ship`: it changes code or state others depend on.",
		),
	surface: text().describe(
		"Where the work lives and how large it is, as observed: repositories, directories, file counts, item counts (issues, endpoints, tests), with paths. Facts about the work, never a number of subagents.",
	),
	shared: text()
		.optional()
		.describe(
			"What every part of the work must read before its own part (files, docs, specs) and roughly how much. Omit when the parts share nothing.",
		),
	verify: text().describe(
		'How a result can be checked by running something (tests, commands, a reproduction, a real session), or `none` when only reading can judge it. With `changes: "files"`, name a command that runs in this checkout (`help://subagent_swarm/brief`).',
	),
	changes: z.enum(CHANGES).describe("`none`: read-only work. `files`: the work edits files in the checkout."),
	paths: z
		.array(text())
		.optional()
		.describe(
			'Files or directories the work will change, relative to the working directory; only with `changes: "files"`. They tell this orchestrator its scope and let running orchestrators spot an overlap. Omit when the targets are not known yet.',
		),
	constraints: z
		.array(text())
		.optional()
		.describe("Rules the user set for this work: branches, pushing, models not to use, time or cost limits. Omit when there are none."),
});

export type Brief = z.infer<typeof paramsSchema>;

const DIFFICULTY: Readonly<Record<Difficulty, string>> = {
	routine: "routine: the method and the place are known; the work is labour",
	subtle: "subtle: the answer exists but is easy to get wrong",
	open: "open: the cause or the design is not known yet",
};

const STAKE: Readonly<Record<Stakes, string>> = {
	explore: "explore: the result informs a next step that is checked anyway",
	decide: "decide: the user decides on the result",
	ship: "ship: the result changes code or state others depend on",
};

const CHANGE: Readonly<Record<Changes, string>> = {
	none: "none: read-only work; no file in the checkout changes",
	files: "files: the work edits files in the checkout",
};

const section = (title: string, body: string): string => `# ${title}\n${body}`;

const HAND_BACK_TITLE = "Hand-back condition";

export const HAND_BACK_HEADING = `# ${HAND_BACK_TITLE}`;

export function handBackGated(brief: Brief): boolean {
	return brief.changes === "files" && !/^none\b/i.test(brief.verify.trim());
}

export function assignmentGated(assignment: string): boolean {
	return assignment.split("\n").some((line) => line.trimEnd() === HAND_BACK_HEADING);
}

const HAND_BACK_BODY =
	"Your final `yield` is refused until a command run with `sh` in a `flow` has exited 0 on the checkout exactly as it stands at that `yield`. Run the Verification above that way after the last change has landed in the checkout; any later change, by a child, a hand-back or the command itself, voids that pass and needs a new run. For a new run, `start` a flow: `continue` does not run a command that passed again, it returns the stored result. When the verification cannot run here at all, end with `yield` `error` naming the blocker and the command that failed.";

export function assignmentOf(brief: Brief, runtimeLines?: readonly string[]): string {
	const sections = [
		section("Goal", brief.goal),
		section(
			"The user's words",
			brief.request
				.split("\n")
				.map((line) => (line === "" ? ">" : `> ${line}`))
				.join("\n"),
		),
		section("Deliverable", brief.deliverable),
		section("Aspects the result must cover", brief.aspects.map((aspect, index) => `${index + 1}. ${aspect}`).join("\n")),
		...(brief.known === undefined
			? []
			: [section("Known — settled, do not re-establish", brief.known.map((known) => `- ${known.fact} (${known.source})`).join("\n"))]),
		section("Difficulty", [DIFFICULTY[brief.difficulty], ...(brief.hardPart === undefined ? [] : [brief.hardPart])].join("\n")),
		section("Stakes", STAKE[brief.stakes]),
		section("Surface", brief.surface),
		...(brief.shared === undefined ? [] : [section("Shared reading", brief.shared)]),
		section("Verification", brief.verify),
		section("Changes", CHANGE[brief.changes]),
		...(handBackGated(brief) ? [section(HAND_BACK_TITLE, HAND_BACK_BODY)] : []),
		...(brief.paths === undefined || brief.changes !== "files"
			? []
			: [section("Paths the work changes", brief.paths.map((changed) => `- ${changed}`).join("\n"))]),
		...(brief.constraints === undefined
			? []
			: [section("Constraints", brief.constraints.map((constraint) => `- ${constraint}`).join("\n"))]),
		...(runtimeLines === undefined || runtimeLines.length === 0
			? []
			: [section("Runtime environment", runtimeLines.map((line) => `- ${line}`).join("\n"))]),
	];
	return sections.join("\n\n");
}

export function solutionSpaceOf(brief: Brief): string {
	const base =
		brief.difficulty === "open"
			? "open multi-agent orchestration: design decomposition, pick models and isolation boundaries, reconcile conflicting evidence, and synthesize verified results"
			: "subtle multi-agent orchestration: decompose into narrow slices, route to fitting models, verify child transcript evidence, and synthesize results";
	return brief.hardPart === undefined ? base : `${base}; ${brief.hardPart}`;
}

export function briefSummary(brief: Brief): string {
	const lines = [
		`Goal: ${brief.goal}`,
		`Deliverable: ${brief.deliverable}`,
		`Aspects: ${brief.aspects.join(" | ")}`,
		`Surface: ${brief.surface}`,
		`Changes: ${brief.changes}`,
		...(brief.paths === undefined ? [] : [`Paths: ${brief.paths.join(" | ")}`]),
		`Stakes: ${brief.stakes}`,
	];
	if (brief.constraints && brief.constraints.length > 0) {
		lines.push(`Constraints: ${brief.constraints.join(" | ")}`);
	}
	return lines.join("\n");
}

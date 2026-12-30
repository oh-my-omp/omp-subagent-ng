import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import {
	defineUiE2eSuite,
	type TernScreen,
	type TernTreeNode,
	type TuiCellStyle,
	type TuiScreen,
	type TuiTextMatch,
	ternStyleKey,
	ternStylesDiffer,
	tuiColorKey,
	tuiStyleKey,
	tuiStylesDiffer,
	type UiBackend,
	type UiE2eRequest,
	type UiE2eScenario,
	type UiE2eStep,
	type UiE2eTurn,
} from "../omomp-shared/ui-e2e.ts";

const PLUGIN_ROOT = ["."];
const MODEL = "scripted/main";
const ACTIVE = { task: { perCallModel: "on", perCallModelAllow: [MODEL], maxRecursionDepth: 3 } };

const BRIEF = {
	name: "Probe",
	goal: "Show the orchestrator's cards",
	request: "run the probe",
	deliverable: "one line",
	aspects: ["cards"],
	difficulty: "routine",
	stakes: "explore",
	surface: "one empty directory",
	verify: "none",
	changes: "none",
};
const START_PROBE = { name: "subagent_swarm", arguments: BRIEF };
const SWARM_REPORT = "SWARM_REPORT";
const HAND_BACK = { name: "yield", arguments: { data: { result: SWARM_REPORT, evidence: "none", open: "none" } } };
const SWARM_STARTED = "SWARM_STARTED";
const SWARM_DONE = "SWARM_DONE";

const WireMessageSchema = z.object({
	role: z.string(),
	tool_calls: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});

const CalibrationSchema = z.object({ schema: z.literal(1) });
const ScanCacheSchema = z.object({ files: z.record(z.string(), z.unknown()) });

function called(request: UiE2eRequest, tool: string): boolean {
	return request.messages.some((message) => {
		const parsed = WireMessageSchema.safeParse(message);
		return parsed.success && (parsed.data.tool_calls ?? []).some((call) => call.function.name === tool);
	});
}

const isForkChild = (request: UiE2eRequest): boolean =>
	request.messages.some((message) => {
		const parsed = WireMessageSchema.safeParse(message);
		return parsed.success && parsed.data.role === "user" && JSON.stringify(message).includes(FORK_CAUSE);
	});

const ofOrchestrator = (request: UiE2eRequest): boolean => request.toolNames.includes("flow");

function mainTurn(request: UiE2eRequest): UiE2eTurn {
	if (request.body.includes(SWARM_REPORT)) return { text: SWARM_DONE };
	return called(request, "subagent_swarm") ? { text: SWARM_STARTED } : { calls: [START_PROBE] };
}

function assertToolBoundary(requests: readonly UiE2eRequest[]): void {
	const main = requests.find((request) => request.toolNames.includes("subagent_swarm"));
	assert.ok(main !== undefined, "the main agent was not offered subagent_swarm");
	for (const name of ["task", "swarm_message"]) assert.ok(main.toolNames.includes(name), `the main agent was not offered ${name}`);
	for (const name of ["flow", "fork_task"]) assert.ok(!main.toolNames.includes(name), `the main agent was offered ${name}`);
	const orchestrator = requests.find(ofOrchestrator);
	assert.ok(orchestrator?.toolNames.includes("fork_task"), "the orchestrator was not offered fork_task");
}

const OPEN_IN_TUI: readonly UiE2eStep[] = [
	{ kind: "key", combo: "Ctrl+S" },
	{ kind: "wait", ms: 800 },
	{ kind: "key", combo: "Enter" },
];

const openInTern = (lastText: string): readonly UiE2eStep[] => [
	{ kind: "type", text: "/hub" },
	{ kind: "key", combo: "Enter" },
	{ kind: "expect-text", text: lastText },
	{ kind: "key", combo: "Enter" },
	{ kind: "expect-text", text: "Dismiss" },
	{ kind: "tern-click", selector: ".sf-tray-peek .sf-button" },
	{ kind: "expect-text", text: lastText },
	{ kind: "tern-click", selector: ".sf-work-line" },
	{ kind: "tern-click", selector: ".sf-work-line:not(.open)" },
];

type OrchestratorScenario = Omit<UiE2eScenario, "backends" | "steps" | "extensions" | "config" | "session"> & {
	readonly prompt: string;
	readonly lastText: string;
	readonly shown: readonly string[];
};

function inOrchestrator({ prompt, lastText, shown, ...scenario }: OrchestratorScenario): readonly UiE2eScenario[] {
	const run = (backend: UiBackend, open: readonly UiE2eStep[]): UiE2eScenario => ({
		...scenario,
		id: `${scenario.id}-${backend}`,
		backends: [backend],
		extensions: PLUGIN_ROOT,
		config: ACTIVE,
		session: { kind: "persist" },
		steps: [
			{ kind: "type", text: prompt },
			{ kind: "key", combo: "Enter" },
			{ kind: "expect-text", text: SWARM_DONE },
			...open,
			...shown.map((text): UiE2eStep => ({ kind: "expect-text", text })),
		],
	});
	return [run("tui", OPEN_IN_TUI), run("tern", openInTern(lastText))];
}

function only(screen: TuiScreen, text: string): TuiTextMatch {
	const matches = screen.findText(text);
	assert.equal(matches.length, 1, `expected exactly one ${JSON.stringify(text)} on the TUI screen\n${screen.dumpAnnotated()}`);
	const [match] = matches;
	assert.ok(match !== undefined);
	return match;
}

/** The style of the cell holding `match`'s character at `offset`. */
function styleAt(match: TuiTextMatch, offset: number): TuiCellStyle {
	const cell = match.cells[offset];
	assert.ok(cell !== undefined, `no cell ${offset} in ${JSON.stringify(match.lineText)}`);
	return cell.style;
}

function assertDistinct(left: TuiCellStyle, right: TuiCellStyle, what: string, screen: TuiScreen): void {
	assert.ok(tuiStylesDiffer(left, right), `${what}: both render as ${tuiStyleKey(left)}\n${screen.dumpAnnotated()}`);
}

function visible(node: TernTreeNode | undefined, what: string): TernTreeNode {
	assert.ok(node !== undefined, `${what} is not in the Tern tree`);
	assert.ok(node.rect[2] > 0 && node.rect[3] > 0, `${what} has an empty rect ${JSON.stringify(node.rect)}`);
	return node;
}

async function leaveOrchestrator(screen: TernScreen): Promise<void> {
	await screen.click(".sf-tray-main");
	await screen.expectSurface(SWARM_DONE);
}

async function texts(screen: TernScreen, selector: string): Promise<string[]> {
	return (await screen.tree(selector)).map((node) => node.text);
}

const FLOW_DONE = "FLOW_CHECKED";
const NO_SESSIONS = "No sessions yet";
const REFUSAL = "no flow is running in this session";

const FORK_CONTEXT = "Probe the fork card";
const FORK_TASK = "Report back";
const FORK_REPORT = "FORK_REPORT";
const FORK_SPAWNED = "FORK_SPAWNED";
const FORK_SEEN = "FORK_RESULT_SEEN";
const FORK_GHOST = "no agent `ghost` is registered";
const FORK_CAUSE = '<system-notice cause=\\"fork_task\\"';

const USAGE_TRANSCRIPTS = ["a.jsonl", "b.jsonl"];
const USAGE_DISABLED = "subagent-usage: disabled; no calibration on this machine";
const USAGE_CALIBRATED = `subagent-usage: calibrated from ${USAGE_TRANSCRIPTS.length} transcripts (${USAGE_TRANSCRIPTS.length} read this time)`;
const USAGE_ENABLED = "subagent-usage: enabled; per-dispatch averages";

export default defineUiE2eSuite({
	scenarios: [
		...inOrchestrator({
			id: "flow-tool-card",
			covers: [{ kind: "tool-render", file: "extensions/flow/index.ts", name: "flow" }],
			prompt: "check the flow",
			lastText: FLOW_DONE,
			shown: [NO_SESSIONS, REFUSAL],
			provider: {
				kind: "dynamic",
				reply(request) {
					if (!ofOrchestrator(request)) return mainTurn(request);
					if (called(request, "flow")) return { text: FLOW_DONE, calls: [HAND_BACK] };
					return {
						calls: [
							{ name: "flow", arguments: { op: "status" } },
							{ name: "flow", arguments: { op: "stop" } },
						],
					};
				},
			},
			activationMarkers: [FLOW_DONE, NO_SESSIONS, "Refused", REFUSAL],
			assertCommon({ requests }) {
				assertToolBoundary(requests);
				const answered = requests.find((request) => called(request, "flow"));
				assert.ok(answered !== undefined, "omp never sent the flow results back");
				assert.ok(answered.body.includes(`refused: ${REFUSAL}`), "the refused flow call's text did not reach the model");
			},
			assertTui({ screen }) {
				const status = only(screen, "Flow status");
				const empty = only(screen, NO_SESSIONS);
				const refusedHead = only(screen, "Flow stop");
				const refused = only(screen, "Refused");
				const reason = only(screen, REFUSAL);
				const label = styleAt(status, 0);
				assert.ok(label.bold, `the card label is not bold\n${screen.dumpAnnotated()}`);
				assertDistinct(label, styleAt(status, "Flow ".length), "card label vs its op summary", screen);
				assert.equal(empty.row, status.row + 1, `the status body does not follow its head row\n${screen.dumpAnnotated()}`);
				assert.equal(empty.col, status.col);
				assert.equal(refused.row, refusedHead.row + 1, `the refusal does not follow its head row\n${screen.dumpAnnotated()}`);
				assert.equal(reason.row, refused.row + 1);
				assert.ok(refused.dominantStyle.bold, "the refusal heading is not bold");
				assert.ok(!reason.dominantStyle.bold, "the refusal reason is bold like its heading");
				assert.equal(
					tuiColorKey(reason.dominantStyle.fg),
					tuiColorKey(refused.dominantStyle.fg),
					"the refusal reason and heading differ in tone",
				);
				assertDistinct(refused.dominantStyle, empty.dominantStyle, "refusal vs empty-flow body", screen);
				assertDistinct(empty.dominantStyle, label, "empty-flow body vs card label", screen);
			},
			async assertTern({ screen }) {
				assert.deepEqual(await texts(screen, ".sf-work-text"), ["Flow", "Flow"]);
				assert.deepEqual(await texts(screen, ".sf-work-cmd"), ['op="status"', 'op="stop"']);
				const cards = await screen.tree(".sf-tool.sf-work-open");
				assert.equal(cards.length, 2, `expected two opened flow cards: ${JSON.stringify(cards)}`);
				const empty = await screen.findByText(".sf-tool .sf-tool-body span", NO_SESSIONS);
				const refused = await screen.findByText(".sf-tool .sf-tool-body span", "Refused");
				const reason = await screen.findByText(".sf-tool .sf-tool-body span", REFUSAL);
				visible(empty?.tree, "the empty-flow body");
				visible(refused?.tree, "the refusal heading");
				visible(reason?.tree, "the refusal reason");
				assert.ok(empty && refused && reason);
				assert.ok(empty.tree.className.includes("sf-t-muted"), `empty-flow body class ${empty.tree.className}`);
				assert.ok(refused.tree.className.includes("sf-t-strong"), `refusal heading class ${refused.tree.className}`);
				assert.ok(refused.tree.rect[1] < reason.tree.rect[1], "the refusal reason is not below its heading");
				assert.ok(
					ternStylesDiffer(refused.computed, empty.computed),
					`refusal (${ternStyleKey(refused.computed)}) and empty-flow body (${ternStyleKey(empty.computed)}) look the same`,
				);
				assert.equal(reason.computed.color, refused.computed.color, "the refusal reason and heading differ in tone");
				await leaveOrchestrator(screen);
			},
		}),
		...inOrchestrator({
			id: "fork-task-tool-card",
			covers: [{ kind: "tool-render", file: "extensions/fork-task/index.ts", name: "fork_task" }],
			prompt: "fork a probe",
			lastText: FORK_SEEN,
			shown: [FORK_GHOST],
			provider: {
				kind: "dynamic",
				reply(request) {
					if (request.body.includes("You check one dispatch")) return { text: "report-limit: false" };
					if (isForkChild(request)) return { calls: [{ name: "yield", arguments: { data: { report: FORK_REPORT } } }] };
					if (!ofOrchestrator(request)) return mainTurn(request);
					if (request.body.includes(FORK_REPORT)) return { text: FORK_SEEN, calls: [HAND_BACK] };
					if (called(request, "fork_task")) return { text: FORK_SPAWNED };
					return {
						calls: [
							{ name: "fork_task", arguments: { context: FORK_CONTEXT, tasks: [{ name: "probe", from: "self", task: FORK_TASK }] } },
							{ name: "fork_task", arguments: { context: "Fork a stranger", tasks: [{ from: "ghost", task: FORK_TASK }] } },
						],
					};
				},
			},
			activationMarkers: [FORK_SPAWNED, FORK_SEEN, "Not forked:", FORK_GHOST],
			assertCommon({ requests }) {
				assertToolBoundary(requests);
				const child = requests.find((request) => isForkChild(request));
				assert.ok(child !== undefined, "no fork child ever reached the model");
				assert.ok(child.body.includes(FORK_TASK), "the fork child did not receive its assignment");
				assert.ok(
					requests.some((request) => !isForkChild(request) && request.body.includes(FORK_REPORT)),
					"the fork child's yield never reached the parent",
				);
				assert.ok(
					requests.some((request) => called(request, "fork_task") && request.body.includes(FORK_GHOST)),
					"the refused fork_task call's reason never reached the model",
				);
			},
			assertTui({ screen }) {
				const head = only(screen, `Fork Task probe · ${FORK_CONTEXT}`);
				const row = only(screen, `probe ⟦fork:self⟧ [background] ${FORK_CONTEXT} ${FORK_TASK}`);
				const label = styleAt(head, 0);
				assert.ok(label.bold, `the card label is not bold\n${screen.dumpAnnotated()}`);
				assertDistinct(label, styleAt(head, "Fork Task ".length), "card label vs its task summary", screen);
				assert.equal(row.row, head.row + 1, `the agent row does not follow the head row\n${screen.dumpAnnotated()}`);
				const name = styleAt(row, 0);
				assert.ok(name.bold, `the agent name is not bold\n${screen.dumpAnnotated()}`);
				assertDistinct(name, styleAt(row, "probe ".length), "agent name vs its agent definition", screen);
				assertDistinct(name, styleAt(row, "probe ⟦fork:self⟧ ".length), "agent name vs its background badge", screen);
				const refusedHead = only(screen, "Fork Task 1 tasks · Fork a stranger");
				const refused = only(screen, "Not forked:");
				assert.equal(refused.row, refusedHead.row + 1, `the refusal does not follow its head row\n${screen.dumpAnnotated()}`);
				const reason = only(screen, FORK_GHOST);
				assert.equal(reason.row, refused.row, `the refusal reason left the refusal line\n${screen.dumpAnnotated()}`);
				assert.ok(refused.dominantStyle.bold && !reason.dominantStyle.bold, `refusal label and reason weights\n${screen.dumpAnnotated()}`);
				assert.equal(
					tuiColorKey(reason.dominantStyle.fg),
					tuiColorKey(refused.dominantStyle.fg),
					"the refusal label and reason differ in tone",
				);
				assertDistinct(reason.dominantStyle, styleAt(row, row.cells.length - 1), "refusal reason vs the spawned agent's task", screen);
			},
			async assertTern({ screen }) {
				assert.deepEqual(await texts(screen, ".sf-work-text"), ["Fork Task", "Fork Task"]);
				assert.deepEqual(await texts(screen, ".sf-work-cmd"), [
					`context="${FORK_CONTEXT}", tasks=[1 items]`,
					'context="Fork a stranger", tasks=[1 items]',
				]);
				const refused = await screen.findByText(".sf-tool .sf-tool-body span", "Not forked:");
				const reason = await screen.findByText(".sf-tool .sf-tool-body span", FORK_GHOST);
				visible(refused?.tree, "the fork refusal label");
				visible(reason?.tree, "the fork refusal reason");
				assert.ok(refused && reason);
				assert.ok(refused.tree.className.includes("sf-t-strong"), `fork refusal label class ${refused.tree.className}`);
				assert.equal(reason.computed.color, refused.computed.color, "the fork refusal label and reason differ in tone");
				const name = await screen.findByText(".sf-tool .sf-agent-name", "probe");
				visible(name?.tree, "the fork child's name");
				const badges = await screen.tree(".sf-tool .sf-badge");
				assert.deepEqual(
					badges.map((badge) => badge.text),
					["fork:self", "background"],
				);
				for (const badge of badges) visible(badge, `badge ${badge.text}`);
				const task = (await screen.tree(".sf-tool .sf-agent-task"))[0];
				assert.equal(visible(task, "the fork child's task").text, `${FORK_CONTEXT} ${FORK_TASK}`);
				const badge = await screen.findByText(".sf-tool .sf-badge", "fork:self");
				assert.ok(name && badge);
				assert.ok(
					ternStylesDiffer(name.computed, badge.computed),
					`agent name (${ternStyleKey(name.computed)}) and badge (${ternStyleKey(badge.computed)}) look the same`,
				);
				await leaveOrchestrator(screen);
			},
		}),
		{
			id: "subagent-usage-command",
			covers: [{ kind: "command", file: "extensions/subagent-usage/index.ts", name: "subagent-usage" }],
			extensions: PLUGIN_ROOT,
			config: ACTIVE,
			// Transcripts only the run's own agent directory holds: the scan must find these two and nothing else.
			async fixture(context) {
				const sessions = path.join(context.agentDir, "sessions", "--fixture--");
				await mkdir(sessions, { recursive: true });
				const planted = USAGE_TRANSCRIPTS.map((name) => path.join(sessions, name));
				for (const file of planted) await writeFile(file, "");
				return {
					async cleanup() {
						const calibration = await readFile(path.join(context.agentDir, "subagent-usage", "calibration.json"), "utf8");
						assert.ok(
							CalibrationSchema.safeParse(JSON.parse(calibration)).success,
							"the calibration under the run's agent directory is invalid",
						);
						const cache = ScanCacheSchema.parse(
							JSON.parse(await readFile(path.join(context.agentDir, "cache", "subagent-usage", "transcripts.json"), "utf8")),
						);
						assert.deepEqual(
							Object.keys(cache.files).sort(),
							planted.sort(),
							"the scan read transcripts outside the run's agent directory",
						);
					},
				};
			},
			provider: { kind: "dynamic", reply: () => ({ text: "ok" }) },
			steps: [
				{ kind: "type", text: "/subagent-usage" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: USAGE_DISABLED },
				{ kind: "type", text: "/subagent-usage on" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: USAGE_CALIBRATED },
				{ kind: "type", text: "/subagent-usage" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: USAGE_ENABLED },
			],
			activationMarkers: [USAGE_ENABLED],
			assertCommon({ requests }) {
				assert.deepEqual(requests, [], "a slash command reached the model");
			},
			assertTui({ screen }) {
				const disabled = only(screen, USAGE_DISABLED);
				const calibrated = only(screen, USAGE_CALIBRATED);
				const enabled = only(screen, USAGE_ENABLED);
				assert.ok(disabled.row < calibrated.row && calibrated.row < enabled.row, `the notices are out of order\n${screen.dumpAnnotated()}`);
				const isolated = /\/tmp\/omomp-ui-e2e-tui-subagent-usage-command-[^/]+\/home\/\.omp\/agent\/subagent-usage\/calibration\.json/;
				const paths = screen.lines.filter((line) => isolated.test(line));
				assert.equal(paths.length, 2, `both status notices must name the run's own calibration file\n${screen.dumpAnnotated()}`);
				for (const notice of [disabled, calibrated, enabled]) {
					assert.notEqual(notice.dominantStyle.fg.kind, "default", `notice ${JSON.stringify(notice.lineText)} has no notice styling`);
				}
			},
			async assertTern({ screen }) {
				const notice = await screen.findByText(".sf-row > .sf-text", USAGE_ENABLED);
				const node = visible(notice?.tree, "the status notice");
				const [x, y, , height] = node.rect;
				const icon = (await screen.dump(".sf-row > .sf-icon")).find(
					(candidate) => candidate.visible && Math.abs(candidate.rect[1] - y) < height && candidate.rect[0] < x,
				);
				assert.ok(icon !== undefined, "the Tern status notice carries no tone icon");
				// Tern's tree cuts node text at 200 characters, inside the calibration path.
				assert.match(node.text, /\(\/tmp\/omomp-ui-e2e-tern-subagent-usage-command-[^/]+\/home\/\.omp\//);
			},
		},
	],
});

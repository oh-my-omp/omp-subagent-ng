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
	type UiE2eRequest,
} from "../omomp-shared/ui-e2e.ts";

// The plugin loads as the package omp installs: its root, so `agents/` (fork_task's `fork:self` child) is discovered.
const PLUGIN_ROOT = ["."];
// `swarm` (the default) leaves the main agent only `subagent_swarm`, and at omp's default `task.maxRecursionDepth` of 1
// it also posts a "swarm mode is off" warning; `direct` gives the main agent `flow` and `fork_task` without that notice.
const DIRECT = { "omp-subagent-ng": { delegation: "direct" } };

const WireMessageSchema = z.object({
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

function assertDirectDelegation(requests: readonly UiE2eRequest[]): void {
	const main = requests.find((request) => request.toolNames.includes("flow"));
	assert.ok(main !== undefined, `no request offered the main agent \`flow\`: ${JSON.stringify(requests.map((r) => r.toolNames))}`);
	assert.ok(main.toolNames.includes("fork_task"), `direct delegation did not give the main agent fork_task: ${main.toolNames.join(",")}`);
	assert.ok(!main.toolNames.includes("subagent_swarm"), "direct delegation still offered subagent_swarm");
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

async function texts(screen: TernScreen, selector: string): Promise<string[]> {
	return (await screen.tree(selector)).map((node) => node.text);
}

/** Waits until Tern shows `count` or more visible nodes whose text is `text`; `plugins expect` does not see dialogs. */
async function waitForNodes(screen: TernScreen, text: string, count: number): Promise<void> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const found = (await screen.tree()).filter((node) => node.text === text && node.rect[2] > 0 && node.rect[3] > 0);
		if (found.length >= count) return;
		if (Date.now() > deadline) assert.fail(`Tern shows ${found.length} visible ${JSON.stringify(text)}, expected ${count} or more`);
		await Bun.sleep(200);
	}
}

const FLOW_DONE = "FLOW_CHECKED";
const NO_SESSIONS = "No sessions yet";
const REFUSAL = "input.brief: no value is stored under this key";

const FORK_CONTEXT = "Probe the fork card";
const FORK_TASK = "Report back";
const FORK_REPORT = "FORK_REPORT";
const FORK_SPAWNED = "FORK_SPAWNED";
const FORK_SEEN = "FORK_RESULT_SEEN";
const FORK_GHOST = "no agent `ghost` is registered";
// How a fork child's request names its cause, as it appears in the request's raw JSON body.
const FORK_CHILD = 'cause=\\"fork_task\\"';

const SPLIT_FILE = "split.jsonl";
const SPLIT_KEY = "work#1";
const SPLIT_SESSION = "Work-1";
const SPLIT_DETAILS = "The assignment covers two unrelated modules.";
const SPLIT_PARTS = [{ module: "parser" }, { module: "renderer" }].map((part) => JSON.stringify(part));
const SPLIT_STALE = `The split request of ${SPLIT_KEY} is no longer waiting for an answer`;
const SPLIT_REASON_PROMPT = `Why refuse splitting ${SPLIT_KEY}?`;

const USAGE_TRANSCRIPTS = ["a.jsonl", "b.jsonl"];
const USAGE_DISABLED = "subagent-usage: disabled; no calibration on this machine";
const USAGE_CALIBRATED = `subagent-usage: calibrated from ${USAGE_TRANSCRIPTS.length} transcripts (${USAGE_TRANSCRIPTS.length} read this time)`;
const USAGE_ENABLED = "subagent-usage: enabled; per-dispatch averages";

function splitSession(cwd: string): string {
	const entries = [
		{ type: "session", version: 3, id: "01a26a27-0000-7000-8000-00000000f100", timestamp: "2026-12-12T00:00:00.000Z", cwd },
		{
			type: "custom_message",
			id: "f1000001",
			parentId: null,
			timestamp: "2026-12-12T00:00:01.000Z",
			customType: "flow-split",
			content: `Flow item \`${SPLIT_KEY}\` (session \`${SPLIT_SESSION}\`) asks to split its assignment into ${SPLIT_PARTS.length} parts.`,
			display: true,
			details: { flow: "flow-e2e", key: SPLIT_KEY, session: SPLIT_SESSION, details: SPLIT_DETAILS, parts: SPLIT_PARTS },
		},
	];
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "flow-tool-card",
			covers: [{ kind: "tool-render", file: "extensions/flow/index.ts", name: "flow" }],
			extensions: PLUGIN_ROOT,
			pluginSettings: DIRECT,
			// A flow keeps its journal next to the session file.
			session: { kind: "persist" },
			provider: {
				kind: "dynamic",
				reply(request) {
					if (called(request, "flow")) return { text: FLOW_DONE };
					return {
						calls: [
							{ name: "flow", arguments: { op: "status" } },
							{ name: "flow", arguments: { op: "value", keys: ["input.brief"] } },
						],
					};
				},
			},
			steps: [
				{ kind: "type", text: "check the flow" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: FLOW_DONE },
				// Tern folds finished tool calls into one-line work rows; opening them shows the cards.
				{ kind: "tern-click", selector: ".sf-work-line" },
				{ kind: "tern-click", selector: ".sf-work-line:not(.open)" },
				{ kind: "expect-text", text: NO_SESSIONS },
				{ kind: "expect-text", text: REFUSAL },
			],
			activationMarkers: [FLOW_DONE, NO_SESSIONS, "Refused", REFUSAL],
			assertCommon({ requests }) {
				assertDirectDelegation(requests);
				const answered = requests.find((request) => called(request, "flow"));
				assert.ok(answered !== undefined, "omp never sent the flow results back");
				assert.ok(answered.body.includes(`refused: ${REFUSAL}`), "the refused flow call's text did not reach the model");
			},
			assertTui({ screen }) {
				const status = only(screen, "Flow status");
				const empty = only(screen, NO_SESSIONS);
				const refusedHead = only(screen, "Flow value input.brief");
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
				assert.deepEqual(await texts(screen, ".sf-work-cmd"), ['op="status"', 'op="value", keys=[1 items]']);
				const cards = await screen.tree(".sf-tool");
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
			},
		},
		{
			id: "fork-task-tool-card",
			covers: [{ kind: "tool-render", file: "extensions/fork-task/index.ts", name: "fork_task" }],
			extensions: PLUGIN_ROOT,
			pluginSettings: DIRECT,
			// fork_task forks the persisted session file.
			session: { kind: "persist" },
			provider: {
				kind: "dynamic",
				reply(request) {
					if (request.body.includes("You check one dispatch")) return { text: "report-limit: false" };
					if (request.body.includes(FORK_CHILD)) return { calls: [{ name: "yield", arguments: { data: { report: FORK_REPORT } } }] };
					if (request.body.includes(FORK_REPORT)) return { text: FORK_SEEN };
					if (called(request, "fork_task")) return { text: FORK_SPAWNED };
					return {
						calls: [
							{ name: "fork_task", arguments: { context: FORK_CONTEXT, tasks: [{ name: "probe", task: FORK_TASK }] } },
							{ name: "fork_task", arguments: { context: "Fork a stranger", tasks: [{ from: "ghost", task: FORK_TASK }] } },
						],
					};
				},
			},
			steps: [
				{ kind: "type", text: "fork a probe" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: FORK_SPAWNED },
				{ kind: "expect-text", text: FORK_SEEN },
				{ kind: "tern-click", selector: ".sf-work-line" },
				{ kind: "tern-click", selector: ".sf-work-line:not(.open)" },
				{ kind: "expect-text", text: FORK_GHOST },
			],
			activationMarkers: [FORK_SPAWNED, FORK_SEEN, "Not forked:", FORK_GHOST],
			assertCommon({ requests }) {
				assertDirectDelegation(requests);
				const child = requests.find((request) => request.body.includes(FORK_CHILD));
				assert.ok(child !== undefined, "no fork child ever reached the model");
				assert.ok(child.body.includes(FORK_TASK), "the fork child did not receive its assignment");
				assert.ok(
					requests.some((request) => !request.body.includes(FORK_CHILD) && request.body.includes(FORK_REPORT)),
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
			},
		},
		{
			id: "flow-split-message",
			covers: [{ kind: "message-renderer", file: "extensions/flow/index.ts", name: "flow-split" }],
			extensions: PLUGIN_ROOT,
			pluginSettings: DIRECT,
			// The split request a live flow sends, replayed from a session file.
			session: { kind: "resume", file: SPLIT_FILE },
			async fixture(context) {
				await writeFile(path.join(context.cwd, SPLIT_FILE), splitSession(context.cwd));
				return undefined;
			},
			provider: { kind: "dynamic", reply: () => ({ text: "ok" }) },
			steps: [
				{ kind: "expect-text", text: "Split request" },
				{ kind: "expect-text", text: SPLIT_DETAILS },
			],
			activationMarkers: ["Split request", SPLIT_DETAILS, "Agree", "Disagree"],
			assertTui({ screen }) {
				const head = only(screen, `Split request · ${SPLIT_KEY}`);
				assert.ok(styleAt(head, 0).bold, `the request title is not bold\n${screen.dumpAnnotated()}`);
				assertDistinct(styleAt(head, 0), styleAt(head, "Split request · ".length), "request title vs its item key", screen);
				const rows = [`Item     ${SPLIT_KEY}`, `Session  ${SPLIT_SESSION}`, `Parts    ${SPLIT_PARTS.length}`].map((text) =>
					only(screen, text),
				);
				for (const [index, row] of rows.entries()) {
					assert.equal(row.row, head.row + 1 + index, `kv row ${index} is out of place\n${screen.dumpAnnotated()}`);
					assert.ok(row.col > head.col, `kv row ${index} is not inset under the title\n${screen.dumpAnnotated()}`);
					assertDistinct(styleAt(row, 0), styleAt(row, row.cells.length - 1), `kv key vs value on row ${index}`, screen);
				}
				const details = only(screen, SPLIT_DETAILS);
				const parts = SPLIT_PARTS.map((part, index) => {
					const item = only(screen, `• ${part}  ${index + 1}`);
					assert.ok(item.row > details.row, `part ${index + 1} is not listed below the details`);
					return item;
				});
				const buttons = only(screen, "[ Agree ] [ Disagree ]");
				assert.ok(buttons.row > (parts.at(-1)?.row ?? 0), `the buttons are not below the parts\n${screen.dumpAnnotated()}`);
				assertDistinct(styleAt(buttons, 2), styleAt(buttons, "[ Agree ] [ ".length), "primary Agree vs plain Disagree", screen);
			},
			async assertTern({ screen }) {
				const title = await screen.findByText(".sf-section-head span", "Split request");
				const key = await screen.findByText(".sf-section-head span", `· ${SPLIT_KEY}`);
				visible(title?.tree, "the request title");
				visible(key?.tree, "the request's item key");
				assert.ok(title && key);
				assert.ok(title.tree.className.includes("sf-t-strong"), `title class ${title.tree.className}`);
				assert.ok(ternStylesDiffer(title.computed, key.computed), "the request title and its item key look the same");
				assert.deepEqual(await texts(screen, ".sf-section .sf-kv-k"), ["Item", "Session", "Parts"]);
				assert.deepEqual(await texts(screen, ".sf-section .sf-kv-v"), [SPLIT_KEY, SPLIT_SESSION, String(SPLIT_PARTS.length)]);
				assert.deepEqual(await texts(screen, ".sf-section .sf-item-label"), SPLIT_PARTS);
				assert.deepEqual(await texts(screen, ".sf-section .sf-buttons .sf-btn-label"), ["Agree", "Disagree"]);
				for (const button of await screen.tree(".sf-section .sf-buttons button")) visible(button, "a split answer button");
				// Read before any click puts the pointer on a button. The buttons sit side by side, so ternStylesDiffer
				// (which counts x) would always differ; the primary variant is the fill.
				const agree = await screen.findByText(".sf-section .sf-buttons button", "Agree");
				const disagree = await screen.findByText(".sf-section .sf-buttons button", "Disagree");
				assert.ok(agree && disagree);
				assert.notEqual(
					agree.computed.backgroundColor,
					disagree.computed.backgroundColor,
					`primary Agree (${ternStyleKey(agree.computed)}) and plain Disagree (${ternStyleKey(disagree.computed)}) share one fill`,
				);
				// The replayed request belongs to no running flow: Agree reports it stale at once; Disagree first asks
				// for the reason, then reports it stale too.
				await screen.click(".sf-section .sf-buttons button");
				await waitForNodes(screen, SPLIT_STALE, 1);
				await screen.click(".sf-section .sf-buttons button:last-child");
				await waitForNodes(screen, SPLIT_REASON_PROMPT, 1);
				await screen.type("Both modules share one parser");
				await screen.key("Enter");
				await waitForNodes(screen, SPLIT_STALE, 2);
			},
		},
		{
			id: "subagent-usage-command",
			covers: [{ kind: "command", file: "extensions/subagent-usage/index.ts", name: "subagent-usage" }],
			extensions: PLUGIN_ROOT,
			pluginSettings: DIRECT,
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

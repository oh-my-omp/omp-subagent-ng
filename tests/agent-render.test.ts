import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import type { AgentProgress, AgentToolResult, SingleResult, TaskToolDetails } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { resolveChildren, setNativeRenderingForTest, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import { flowAgents } from "../extensions/flow/index.ts";
import { Journal } from "../extensions/flow/journal.ts";
import type { Call } from "../extensions/flow/kernel.ts";
import { flowLabel, renderFlowCall, renderFlowResult } from "../extensions/flow/render.ts";
import { forkTaskLabel, renderForkTaskCall, renderForkTaskResult } from "../extensions/fork-task/render.ts";
import { LANGUAGE_ENV } from "../omomp-shared/i18n.ts";

function nodesIn(value: unknown): UiNode[] {
	return resolveChildren(value)().flatMap((node) => [node, ...nodesIn(node.children())]);
}

function ofKind<K extends UiKind>(value: unknown, kind: K): UiNode<K>[] {
	return nodesIn(value).filter((node): node is UiNode<K> => node.kind === kind);
}

afterEach(() => setNativeRenderingForTest(false));

const language = process.env[LANGUAGE_ENV];
beforeAll(() => {
	process.env[LANGUAGE_ENV] = "en";
});
afterAll(() => {
	if (language === undefined) delete process.env[LANGUAGE_ENV];
	else process.env[LANGUAGE_ENV] = language;
});

const high = THINKING_EFFORTS.find((effort) => String(effort) === "high");

const progress = (overrides: Partial<AgentProgress> & Pick<AgentProgress, "id" | "status">): AgentProgress => ({
	index: 0,
	agent: "task:mid",
	agentSource: "bundled",
	task: "Complete assignment thoroughly:\nWrite the tests",
	recentTools: [],
	recentOutput: [],
	toolCount: 4,
	requests: 3,
	tokens: 1200,
	cost: 0.02,
	durationMs: 5000,
	resolvedModel: "pool/model-a",
	resolvedThinkingLevel: high,
	...overrides,
});

const settled: SingleResult = {
	index: 2,
	id: "Docs",
	agent: "task:low",
	agentSource: "bundled",
	task: "Write the docs",
	description: "Docs pass",
	exitCode: 1,
	output: "Spawned agent Docs; read proc:// lists jobs",
	stderr: "",
	truncated: false,
	durationMs: 9000,
	tokens: 800,
	requests: 2,
	resolvedModelIdentity: "pool/model-b",
	error: "exit 1",
};

const details: TaskToolDetails = {
	projectAgentsDir: null,
	results: [settled],
	totalDurationMs: 9000,
	progress: [progress({ id: "Tests", status: "running" }), progress({ id: "Lint", index: 1, status: "pending" })],
	async: { state: "running", jobId: "Tests", type: "task" },
};

const result = (value: unknown, isError = false): AgentToolResult<unknown> => ({
	content: [{ type: "text", text: "Spawned agent Tests; read proc:// lists jobs/services" }],
	details: value,
	isError,
});

describe("fork_task card", () => {
	test("the body is one agent node per subagent with status, model and stats from the host task details", () => {
		setNativeRenderingForTest(true);
		const body = renderForkTaskResult(result(details), { expanded: false, isPartial: true });
		const agents = ofKind(body, "agent").map((node) => node.props());
		expect(agents.map(({ name, status, model, thinking }) => ({ name, status, model, thinking }))).toEqual([
			{ name: "Docs", status: "failed", model: "pool/model-b", thinking: undefined },
			{ name: "Tests", status: "running", model: "pool/model-a", thinking: "thinkingHigh" },
			{ name: "Lint", status: "pending", model: "pool/model-a", thinking: "thinkingHigh" },
		]);
		expect(agents[1]?.stats).toMatchObject({ tools: 4, requests: 3, tokens: 1200, cost: 0.02, age: 5000 });
		expect(agents[0]?.stats).toMatchObject({ requests: 2, tokens: 800, took: 9000 });
		expect(agents.map((agent) => agent.badges)).toEqual([[{ text: "background" }], [{ text: "background" }], [{ text: "background" }]]);
		expect(ofKind(body, "text")).toEqual([]);
		expect(agents.map((agent) => agent.collapsed)).toEqual([true, true, true]);
	});

	test("expanding unfolds each agent's assignment without the assignment prefix", () => {
		const body = renderForkTaskResult(result(details), { expanded: true, isPartial: false });
		expect(ofKind(body, "agent").map((node) => node.props().collapsed)).toEqual([false, false, false]);
		expect(ofKind(body, "md").map((node) => node.props().text)).toEqual(["Write the docs", "Write the tests", "Write the tests"]);
	});

	test("in the terminal the call draws the head row: label, then the task names before the context", () => {
		const head = renderForkTaskCall({ context: "smoke\ttest", tasks: [{ name: "Tests" }, { name: "Lint" }] });
		expect(head).toBeDefined();
		const [row] = ofKind(head, "row");
		expect(row?.key()).toBe("head");
		expect(ofKind(head, "text").map((node) => node.props().spans)).toEqual([
			[{ t: forkTaskLabel(), s: "accent strong" }],
			[{ t: "Tests, Lint · smoke test", s: "muted" }],
		]);
	});

	test("the background badge follows the omomp language", () => {
		process.env[LANGUAGE_ENV] = "zh";
		try {
			const body = renderForkTaskResult(result(details), { expanded: false, isPartial: false });
			expect(ofKind(body, "agent").map((node) => node.props().badges)).toEqual([
				[{ text: "后台" }],
				[{ text: "后台" }],
				[{ text: "后台" }],
			]);
		} finally {
			process.env[LANGUAGE_ENV] = "en";
		}
	});

	test("Tern draws no head row of its own", () => {
		setNativeRenderingForTest(true);
		expect(renderForkTaskCall({ context: "x", tasks: [{ name: "Tests" }] })).toBeUndefined();
	});

	test("a final snapshot draws no running timer on its unsettled rows; settled rows keep their duration", () => {
		setNativeRenderingForTest(true);
		const body = renderForkTaskResult(result(details), { expanded: false, isPartial: false });
		const stats = ofKind(body, "agent").map((node) => node.props().stats);
		expect(stats[0]).toMatchObject({ took: 9000 });
		for (const unsettled of stats.slice(1)) {
			expect(unsettled).not.toHaveProperty("age");
			expect(unsettled).not.toHaveProperty("took");
		}
	});

	test("an error result without agent rows shows the failure and the sanitized reason from its content", () => {
		const preflight: AgentToolResult<unknown> = {
			content: [{ type: "text", text: 'Task Probe failed preflight:\tUnknown agent "fork:self".\x1b[31m\x07' }],
			details: { projectAgentsDir: null, results: [], totalDurationMs: 0 },
			isError: true,
		};
		const body = renderForkTaskResult(preflight, { expanded: false, isPartial: false });
		const [line] = ofKind(body, "text");
		expect(line?.props().tone).toBe("error");
		expect(line?.props().spans).toEqual([
			{ t: "Failed: ", s: "error strong" },
			{ t: 'Task Probe failed preflight:   Unknown agent "fork:self".', s: "error" },
		]);
		process.env[LANGUAGE_ENV] = "zh";
		try {
			const zh = renderForkTaskResult(preflight, { expanded: false, isPartial: false });
			expect(ofKind(zh, "text")[0]?.props().spans?.[0]).toEqual({ t: "失败：", s: "error strong" });
		} finally {
			process.env[LANGUAGE_ENV] = "en";
		}
	});

	test("a successful result without agent rows leaves the body to the host", () => {
		const empty = renderForkTaskResult(result({ projectAgentsDir: null, results: [], totalDurationMs: 0 }), {
			expanded: false,
			isPartial: false,
		});
		expect(empty).toBeUndefined();
	});

	test("a refused call shows the refusal from details in the error tone", () => {
		const body = renderForkTaskResult(result({ failure: "fork_task: requires background jobs" }, true), {
			expanded: false,
			isPartial: false,
		});
		const [line] = ofKind(body, "text");
		expect(line?.props().tone).toBe("error");
		expect(line?.props().spans?.map((span) => span.s)).toEqual(["error strong", "error"]);
	});
});

const scratch = mkdtempSync(join(tmpdir(), "flow-card-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const worker: Call = { kind: "agent", role: "flow:worker", task: "Build it.", model: "task:low", prepare: null, inputs: [], types: null };

function openFlow(name: string): Journal {
	const journal = Journal.begin(join(scratch, name), "", null);
	journal.add({ kind: "called", n: 1, key: "a", call: worker });
	journal.add({ kind: "spawned", n: 1, session: "Flow1_worker" });
	journal.add({ kind: "called", n: 2, key: "b", call: worker });
	journal.add({ kind: "spawned", n: 2, session: "Flow2_worker" });
	journal.add({ kind: "settled", n: 2, known: { kind: "value", value: "built" } });
	journal.add({ kind: "called", n: 3, key: "c", call: worker });
	journal.add({ kind: "spawned", n: 3, session: "Flow3_worker" });
	journal.add({ kind: "settled", n: 3, known: { kind: "error", error: "which parser?" } });
	journal.add({ kind: "called", n: 4, key: "d", call: { kind: "sh", command: "bun test" } });
	return journal;
}

describe("flow card", () => {
	test("its details list the subagents of a flow, live from their task jobs or settled from the log, and the body draws them", async () => {
		const journal = openFlow("running");
		const manager = new AsyncJobManager({});
		const release = Promise.withResolvers<void>();
		const reported = Promise.withResolvers<void>();
		const live: TaskToolDetails = {
			projectAgentsDir: null,
			results: [],
			totalDurationMs: 0,
			progress: [progress({ id: "Flow1_worker", status: "running", resolvedModel: "pool/worker" })],
		};
		manager.register(
			"task",
			"flow session",
			async ({ reportProgress }) => {
				await reportProgress("working", { ...live });
				reported.resolve();
				await release.promise;
				return "done";
			},
			{ id: "Flow1_worker", agentId: "Flow1_worker" },
		);
		await reported.promise;
		const agents = flowAgents(journal, (session) => manager.getJob(session));
		release.resolve();
		expect(agents).toMatchObject([
			{ id: "Flow1_worker", task: "#1 flow:worker", status: "running", model: "pool/worker", tools: 4 },
			{ id: "Flow2_worker", task: "#2 flow:worker", status: "done" },
			{ id: "Flow3_worker", task: "#3 flow:worker", status: "failed" },
		]);
		expect(agents).toHaveLength(3);
		expect(agents[0]?.assignment).toBeUndefined();

		setNativeRenderingForTest(true);
		const body = renderFlowResult(result({ accepted: true, mode: "running", agents }), { expanded: false, isPartial: false });
		expect(ofKind(body, "agent").map((node) => [node.props().name, node.props().task, node.props().status])).toEqual([
			["Flow1_worker", "#1 flow:worker", "running"],
			["Flow2_worker", "#2 flow:worker", "done"],
			["Flow3_worker", "#3 flow:worker", "failed"],
		]);
	});

	test("after a stop, a subagent whose call has no result is shown as aborted", () => {
		const journal = openFlow("stopped");
		journal.add({ kind: "stopped", reason: "stopped on request" });
		expect(flowAgents(journal, () => undefined).map(({ id, status }) => [id, status])).toEqual([
			["Flow1_worker", "aborted"],
			["Flow2_worker", "done"],
			["Flow3_worker", "failed"],
		]);
	});

	test("a running session counts on only while the result is partial; the final result draws no timer", () => {
		const agents = [{ id: "Flow1_worker", status: "running", durationMs: 3000 }];
		const final = renderFlowResult(result({ accepted: true, mode: "running", agents }), { expanded: false, isPartial: false });
		expect(ofKind(final, "agent")[0]?.props().stats).not.toHaveProperty("age");
		const partial = renderFlowResult(result({ accepted: true, mode: "running", agents }), { expanded: false, isPartial: true });
		expect(ofKind(partial, "agent")[0]?.props().stats).toMatchObject({ age: 3000 });
	});

	test("a refused call lists the refusals; the terminal head row leads with the op and the file", () => {
		const body = renderFlowResult(result({ accepted: false, refusals: ["no flow is running in this session"] }, true), {
			expanded: false,
			isPartial: false,
		});
		expect(ofKind(body, "text").map((node) => node.props().spans?.[0]?.s)).toEqual(["error strong", "error"]);
		const head = renderFlowCall({ op: "start", path: "flows/build.ts", goal: "build it" });
		expect(ofKind(head, "text").map((node) => node.props().spans)).toEqual([
			[{ t: flowLabel(), s: "accent strong" }],
			[{ t: "start flows/build.ts", s: "muted" }],
		]);
	});
});

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import type { AgentProgress, AgentToolResult, ExtensionAPI, SingleResult, TaskToolDetails } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { resolveChildren, setNativeRenderingForTest, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import type { Json } from "../extensions/flow/defs.ts";
import { claimSplit, decide, type Flow, flowAgents, type Live } from "../extensions/flow/index.ts";
import { flowLabel, renderFlowCall, renderFlowResult } from "../extensions/flow/render.ts";
import type { SplitAnswer } from "../extensions/flow/split.ts";
import { renderSplitRequest, type SplitDecider, type SplitUi, splitRequestSchema } from "../extensions/flow/split-request.ts";
import { definitionKey, modelKey } from "../extensions/flow/state.ts";
import { Store } from "../extensions/flow/store.ts";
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

const OUT: Json = { type: "object" };

function openFlow(): { readonly flow: Flow; readonly fire: () => string[] } {
	const store = new Store([], () => {});
	store.observe({ [definitionKey("task:low")]: "low-1", [modelKey("task:low")]: "cheap" });
	store.submit({
		kind: "define",
		boxes: { work: { agent: "task:low", brief: "Do {{slice}}", in: { slice: "input.slices[]" }, out: OUT, splits: 1, isolated: true } },
	});
	store.submit({ kind: "supply", name: "slices", value: ["a", "b"] });
	store.submit({ kind: "run" });
	const flow: Flow = {
		id: "/sessions/main.jsonl",
		store,
		dir: "/sessions/main",
		running: new Map(),
		live: new Map(),
		kick: () => {},
		driving: false,
	};
	return { flow, fire: () => store.advance().map((firing) => `${firing.key}@${firing.attempt}`) };
}

describe("flow card", () => {
	test("its details list the flow's sessions, live from their task jobs or settled from the item, and the body draws them as agents", async () => {
		const { flow, fire } = openFlow();
		expect(fire()).toEqual(["work#0@1", "work#1@1"]);
		flow.store.spawned("work#0", 1, "Flowwork_0_s1");
		flow.store.spawned("work#1", 1, "Flowwork_1_s1");
		flow.store.settle("work#1", 1, { kind: "done", value: { n: 1 }, handoff: { did: "b" } });
		const manager = new AsyncJobManager({});
		const release = Promise.withResolvers<void>();
		const reported = Promise.withResolvers<void>();
		const live: TaskToolDetails = {
			projectAgentsDir: null,
			results: [],
			totalDurationMs: 0,
			progress: [progress({ id: "Flowwork_0_s1", status: "running", resolvedModel: "pool/worker" })],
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
			{ id: "Flowwork_0_s1", agentId: "Flowwork_0_s1" },
		);
		await reported.promise;
		const agents = flowAgents(flow, (session) => manager.getJob(session));
		release.resolve();
		expect(agents).toMatchObject([
			{ id: "Flowwork_0_s1", task: "work#0", status: "running", model: "pool/worker", tools: 4 },
			{ id: "Flowwork_1_s1", task: "work#1", status: "done" },
		]);
		expect(agents[0]?.assignment).toBeUndefined();

		setNativeRenderingForTest(true);
		const body = renderFlowResult(result({ accepted: true, mode: "running", agents }), { expanded: false, isPartial: false });
		expect(ofKind(body, "agent").map((node) => [node.props().name, node.props().task, node.props().status])).toEqual([
			["Flowwork_0_s1", "work#0", "running"],
			["Flowwork_1_s1", "work#1", "done"],
		]);
	});

	test("a running session counts on only while the result is partial; the final result draws no timer", () => {
		const agents = [{ id: "Flowwork_0_s1", status: "running", durationMs: 3000 }];
		const final = renderFlowResult(result({ accepted: true, mode: "running", agents }), { expanded: false, isPartial: false });
		expect(ofKind(final, "agent")[0]?.props().stats).not.toHaveProperty("age");
		const partial = renderFlowResult(result({ accepted: true, mode: "running", agents }), { expanded: false, isPartial: true });
		expect(ofKind(partial, "agent")[0]?.props().stats).toMatchObject({ age: 3000 });
	});
	test("a refused call lists the refusals; the terminal head row leads with the op", () => {
		const body = renderFlowResult(result({ accepted: false, refusals: ["no split request of `w` is waiting"] }, true), {
			expanded: false,
			isPartial: false,
		});
		expect(ofKind(body, "text").map((node) => node.props().spans?.[0]?.s)).toEqual(["error strong", "error"]);
		const head = renderFlowCall({ op: "agree", keys: ["work#0"] });
		expect(ofKind(head, "text").map((node) => node.props().spans)).toEqual([
			[{ t: flowLabel(), s: "accent strong" }],
			[{ t: "agree work#0", s: "muted" }],
		]);
	});
});

type Sent = Parameters<ExtensionAPI["sendMessage"]>;
type Payload = Exclude<Sent[0], string>;

function payloadOf(sent: readonly Sent[]): Payload {
	const message = sent[0]?.[0];
	if (message === undefined || typeof message === "string") throw new Error("no structured message sent");
	return message;
}

function asking(flow: Flow, session: string, key: string): { readonly answers: SplitAnswer[]; readonly sent: Sent[] } {
	const box = flow.store.state.boxes.work;
	if (box?.kind !== "agent") throw new Error("work is an agent box");
	const live: Live = { key, attempt: 1, box, allowed: { raises: [], reject: false, split: true }, split: { kind: "none" } };
	flow.live.set(session, live);
	const answers: SplitAnswer[] = [];
	const sent: Sent[] = [];
	const claimed = claimSplit(
		(...message) => sent.push(message),
		flow,
		{ id: "ask-1", session, parts: ['{"slice": "a1"}', '"a2"'], details: "two\tfiles" },
		(answer) => answers.push(answer),
	);
	expect(claimed).toBe(true);
	return { answers, sent };
}

function deciderFor(flow: Flow, ui: SplitUi): SplitDecider {
	return {
		decide: (request, verdict) => request.flow === flow.id && decide(flow, request.key, verdict).ok,
		ui: () => ui,
		warn: (error) => {
			throw error;
		},
	};
}

function recordingUi(reply: string | undefined): { readonly ui: SplitUi; readonly notes: string[]; readonly asked: string[] } {
	const notes: string[] = [];
	const asked: string[] = [];
	return {
		notes,
		asked,
		ui: {
			input: async (title) => {
				asked.push(title);
				return reply;
			},
			notify: (message, type) => {
				notes.push(`${type ?? "info"}: ${message}`);
			},
		},
	};
}

async function click(message: Payload, decider: SplitDecider, act: "agree" | "disagree"): Promise<void> {
	const [buttons] = ofKind(renderSplitRequest(message, decider), "buttons");
	if (!buttons?.handlers.onAction) throw new Error("the split request has no answer buttons");
	await buttons.handlers.onAction(act, { type: "action", key: "answer", act, mods: [] });
}

describe("flow-split request", () => {
	test("it is delivered as an aside that triggers a turn, with details naming the flow, item, session and parts", () => {
		const { flow } = openFlow();
		const { sent, answers } = asking(flow, "Flowwork_0_s1", "work#0");
		expect(answers).toEqual([{ kind: "waiting" }]);
		const message = payloadOf(sent);
		expect(sent[0]?.[1]).toEqual({ deliverAs: "aside", triggerTurn: true });
		expect(message.display).toBe(true);
		expect(message.customType).toBe("flow-split");
		expect(splitRequestSchema.parse(message.details)).toEqual({
			flow: "/sessions/main.jsonl",
			key: "work#0",
			session: "Flowwork_0_s1",
			details: "two\tfiles",
			parts: ['{"slice":"a1"}', '"a2"'],
		});
	});

	test("the renderer lists the parts and offers agree and disagree buttons", () => {
		const { flow } = openFlow();
		const { sent } = asking(flow, "Flowwork_0_s1", "work#0");
		const tree = renderSplitRequest(payloadOf(sent), deciderFor(flow, recordingUi(undefined).ui));
		expect(ofKind(tree, "section")).toHaveLength(1);
		expect(ofKind(tree, "item").map((node) => node.props().label)).toEqual(['{"slice":"a1"}', '"a2"']);
		expect(ofKind(tree, "button").map((node) => [node.props().text, node.props().actions?.click])).toEqual([
			["Agree", "agree"],
			["Disagree", "disagree"],
		]);
		const texts = ofKind(tree, "text").map((node) => node.props().text ?? "");
		expect(texts).toHaveLength(1);
		expect(texts[0]).not.toContain("\t");
		expect(texts[0]?.split(/\s+/)).toEqual(["two", "files"]);
	});

	test("agree approves the split through decide; a second answer is refused and shown as a notify", async () => {
		const { flow } = openFlow();
		const { sent, answers } = asking(flow, "Flowwork_0_s1", "work#0");
		const message = payloadOf(sent);
		const { ui, notes } = recordingUi(undefined);
		const decider = deciderFor(flow, ui);
		await click(message, decider, "agree");
		expect(answers).toEqual([{ kind: "waiting" }, { kind: "agreed" }]);
		expect(flow.live.get("Flowwork_0_s1")?.split.kind).toBe("approved");
		expect(notes).toEqual([]);
		await click(message, decider, "agree");
		expect(answers).toHaveLength(2);
		expect(notes).toHaveLength(1);
		expect(notes[0]?.startsWith("warning: ")).toBe(true);
		expect(notes[0]).toContain("work#0");
		expect(decide(flow, "work#0", { kind: "agree" }).ok).toBe(false);
	});

	test("disagree asks for a reason and continues the session with it; cancelling the input answers nothing", async () => {
		const { flow } = openFlow();
		const { sent, answers } = asking(flow, "Flowwork_0_s1", "work#0");
		const message = payloadOf(sent);
		const cancelled = recordingUi(undefined);
		await click(message, deciderFor(flow, cancelled.ui), "disagree");
		expect(cancelled.asked).toHaveLength(1);
		expect(answers).toEqual([{ kind: "waiting" }]);
		expect(flow.live.get("Flowwork_0_s1")?.split.kind).toBe("asked");
		const reasoned = recordingUi("  one piece per file  ");
		await click(message, deciderFor(flow, reasoned.ui), "disagree");
		expect(answers).toEqual([{ kind: "waiting" }, { kind: "disagreed", reason: "one piece per file" }]);
		expect(flow.live.get("Flowwork_0_s1")?.split.kind).toBe("none");
		expect(reasoned.notes).toEqual([]);
	});
});

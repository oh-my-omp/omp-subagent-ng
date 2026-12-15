import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type AskReply,
	BoundedSet,
	createDispatchJudge,
	type DispatchAsk,
	type DispatchCall,
	parseAnswer,
} from "../extensions/_shared/dispatch-gates.ts";
import { resetIsolationState } from "../extensions/_shared/isolation-gate.ts";
import { registerForkTask } from "../extensions/fork-task/index.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { hostSessions, loadExtension } from "./extension-harness.ts";

type Logged = { readonly level: "info" | "warn"; readonly message: string; readonly data: Record<string, unknown> | undefined };

const VERDICTS_LOG = "omp-subagent-ng fork_task verdicts";

const sessionsDir = mkdtempSync(join(tmpdir(), "report-limit-"));
afterAll(() => rmSync(sessionsDir, { recursive: true, force: true }));
const sessions = hostSessions();
afterAll(() => sessions.close());
const mainCtx = stubExtensionContext({
	agent: { kind: "main", id: "caller", name: "main", depth: 0 },
	sessionManager: SessionManager.inMemory("/repo"),
});

function harness(answers: ReadonlyArray<readonly [string, AskReply]>) {
	const logs: Logged[] = [];
	const prompts: string[] = [];
	const memory = new BoundedSet();
	const ask: DispatchAsk = () => async (_system, prompt) => {
		prompts.push(prompt);
		const hit = answers.find(([key]) => prompt.includes(key));
		return hit?.[1] ?? { kind: "text", text: "report-limit: false" };
	};
	const judge = createDispatchJudge({
		log: {
			info: (message, data) => logs.push({ level: "info", message, data }),
			warn: (message, data) => logs.push({ level: "warn", message, data }),
		},
		logPrefix: "omp-subagent-ng fork_task",
		memory,
		ask,
	});
	return { logs, prompts, inspect: (call: DispatchCall, ctx = mainCtx) => judge.inspect(call, ctx) };
}

const TASK_TOOL: AgentTool = {
	name: "task",
	label: "Task",
	description: "Delegate tasks",
	parameters: { type: "object", properties: {} },
	execute: async () => ({ content: [{ type: "text", text: "dispatched" }] }),
};

const CAPPED: readonly [string, AskReply] = ["不超过 50 字", { kind: "text", text: "report-limit: true" }];

describe("BoundedSet", () => {
	test("evicts oldest entries once capacity is reached and refreshes re-added entries", () => {
		const set = new BoundedSet(2);
		set.add("a");
		set.add("b");
		set.add("a");
		set.add("c");
		expect(set.has("a")).toBe(true);
		expect(set.has("b")).toBe(false);
		expect(set.has("c")).toBe(true);
		expect(set.size).toBe(2);
	});
});

describe("report-limit via unified dispatch gate", () => {
	test("a capped item blocks the whole call and names only the flagged item", async () => {
		const h = harness([CAPPED]);
		const reason = await h.inspect({
			context: "repo /work",
			items: [
				{ name: "count", agent: "task:low", task: "统计文件数，汇报不超过 50 字" },
				{ name: "list", agent: "task:low", task: "列出文件" },
			],
		});
		expect(reason).toContain("`count`");
		expect(reason).not.toContain("`list`");
		expect(reason).toContain("local://<name>.md");
	});

	test("a flagged prompt is not remembered: the unchanged resend is judged and blocked again", async () => {
		const h = harness([CAPPED]);
		const call: DispatchCall = { context: "", items: [{ agent: "task:low", task: "汇报不超过 50 字" }] };
		expect(await h.inspect(call)).toContain("`item 1`");
		expect(await h.inspect(call)).toContain("`item 1`");
		expect(h.prompts).toHaveLength(2);
	});

	test("a clear prompt is remembered: the same trimmed context and task skip the model", async () => {
		const h = harness([]);
		expect(await h.inspect({ context: "ctx", items: [{ task: "do it" }] })).toBeNull();
		expect(await h.inspect({ context: "  ctx ", items: [{ task: "do it\n" }] })).toBeNull();
		expect(h.prompts).toHaveLength(1);
		expect(await h.inspect({ context: "ctx", items: [{ task: "do it twice" }] })).toBeNull();
		expect(h.prompts).toHaveLength(2);
	});

	test("the shared context alone can carry the cap", async () => {
		const h = harness([CAPPED]);
		expect(await h.inspect({ context: "每项汇报不超过 50 字", items: [{ task: "count files" }] })).not.toBeNull();
		expect(h.prompts[0]).toContain("<shared-context>\n每项汇报不超过 50 字\n</shared-context>");
	});

	test("only task:* items and items without agent are judged", async () => {
		const h = harness([CAPPED]);
		const reason = await h.inspect({
			context: "",
			items: [
				{ name: "named", agent: "reviewer", task: "汇报不超过 50 字" },
				{ name: "own", task: "ok" },
			],
		});
		expect(reason).toBeNull();
		expect(h.prompts).toHaveLength(1);
		expect(h.prompts[0]).toContain("<assignment>\nok\n</assignment>");
	});

	test("no model, a failed request or an unparseable answer lets the call run and warns", async () => {
		for (const answer of [
			{ kind: "unknown", why: "no model" },
			{ kind: "text", text: "I think so" },
		] satisfies AskReply[]) {
			const h = harness([["x", answer]]);
			expect(await h.inspect({ context: "", items: [{ task: "x" }] })).toBeNull();
			expect(h.logs.some((log) => log.level === "warn")).toBe(true);
			const verdicts = h.logs.find((log) => log.message === VERDICTS_LOG);
			expect(JSON.stringify(verdicts?.data)).toContain('"unknown"');
		}
	});

	test("an unknown verdict is not remembered", async () => {
		const h = harness([["x", { kind: "unknown", why: "deadline" }]]);
		await h.inspect({ context: "", items: [{ task: "x" }] });
		await h.inspect({ context: "", items: [{ task: "x" }] });
		expect(h.prompts).toHaveLength(2);
	});

	test("one verdict log line per judged call, none for calls with nothing to judge", async () => {
		const h = harness([]);
		await h.inspect({ context: "", items: [{ task: "a" }, { task: "b" }] });
		await h.inspect({ context: "", items: [{ agent: "reviewer", task: "c" }] });
		expect(h.logs.filter((log) => log.message === VERDICTS_LOG)).toHaveLength(1);
	});
});

describe("parseAnswer", () => {
	test.each([
		["report-limit: true", "flagged"],
		["**report-limit**: `false`", "clear"],
		["- report-limit : TRUE", "flagged"],
		["Report-Limit: false\nreason", "clear"],
		["yes", "unknown"],
		["report-limit: maybe", "unknown"],
	])("%p → %s", (text, kind) => {
		expect(parseAnswer(text, "report-limit").kind as string).toBe(kind);
	});
});

describe("fork_task dispatch rules", () => {
	afterEach(async () => {
		AgentRegistry.resetGlobalForTests();
		await sessions.disposeAll();
	});

	async function setupForkTask(
		answers: ReadonlyArray<readonly [string, AskReply]>,
		options?: { readonly offersIsolation?: boolean; readonly agentName?: string; readonly agentKind?: "main" | "sub" },
	) {
		const prompts: string[] = [];

		const ask: DispatchAsk = () => async (_system, prompt) => {
			prompts.push(prompt);
			const hit = answers.find(([key]) => prompt.includes(key));
			return hit?.[1] ?? { kind: "text", text: "split: false\nreport-limit: false" };
		};
		const loaded = await loadExtension((pi) => registerForkTask(pi, ask));
		loaded.runtime.getAllTools = () =>
			options?.offersIsolation
				? [
						{
							name: "task",
							description: "Delegate tasks",
							sourceInfo: { path: "<builtin:task>", source: "builtin", scope: "temporary", origin: "top-level" },
							parameters: {
								type: "object",
								properties: { tasks: { type: "array", items: { type: "object", properties: { isolated: { type: "boolean" } } } } },
							},
						},
					]
				: [];
		const registered = loaded.tool("fork_task");
		const sessionManager = SessionManager.create(process.cwd(), sessionsDir);

		const session = sessions.create({
			settings: Settings.isolated({ "task.maxRecursionDepth": 2 }),
			asyncJobManager: new AsyncJobManager({}),
			sessionManager,
			additionalExtensionPaths: [resolve(import.meta.dir, "..")],
		});
		session.getToolByName = (name) => (name === "task" ? TASK_TOOL : undefined);

		AgentRegistry.global().register({
			id: "caller",
			displayName: options?.agentName ?? "caller",
			kind: options?.agentKind ?? "main",
			status: "running",
			session,
			sessionFile: sessionManager.getSessionFile(),
		});

		const ctx = stubExtensionContext({
			cwd: process.cwd(),
			agent: { id: "caller", name: options?.agentName ?? "main", kind: options?.agentKind ?? "main", depth: 0 },
			sessionManager,
			getAsyncJobSnapshot: () => null,
		});
		resetIsolationState(ctx);
		const call = (input: Parameters<typeof registered.execute>[1]) => registered.execute("call-1", input, undefined, undefined, ctx);

		return { prompts, call };
	}

	test("trims whitespace around task:* agent names before matching", async () => {
		const { prompts, call } = await setupForkTask([CAPPED]);
		const result = await call({
			context: "repo",
			tasks: [{ agent: "  task:low  ", name: "worker", task: "汇报不超过 50 字" }],
		});
		expect(result.isError).toBe(true);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("`worker`");
		expect(prompts).toHaveLength(1);
	});

	test("refuses a task:low fork whose assignment runs a real PTY session, without asking the judge", async () => {
		const { prompts, call } = await setupForkTask([]);
		const result = await call({
			context: "repo",
			tasks: [{ agent: "task:low", name: "smoke", task: "Launch omp in a PTY and confirm the banner renders" }],
		});
		expect(result.isError).toBe(true);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("task:low 不承担真实运行时验收");
		expect(text).toContain("`smoke`");
		expect(prompts).toHaveLength(0);
	});

	test("reminds once when two fork_task writers default to shared workspace", async () => {
		const { call } = await setupForkTask([], { offersIsolation: true });
		const result = await call({
			context: "repo",
			tasks: [
				{ name: "First", task: "edit file a" },
				{ name: "Second", task: "edit file b" },
			],
		});
		expect(result.isError).toBe(true);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Not dispatched — a reminder, not a rule.");
		expect(text).toContain('`workspace: "isolated_from_caller"`');
		expect(text).toContain("`First`");
		expect(text).toContain("`Second`");
	});

	test("does not remind when workspace shared is explicitly requested", async () => {
		const { call } = await setupForkTask([], { offersIsolation: true });
		const result = await call({
			context: "repo",
			tasks: [
				{ name: "First", task: "read file a", workspace: "shared" },
				{ name: "Second", task: "read file b", workspace: "shared" },
			],
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).not.toContain("Not dispatched — a reminder, not a rule.");
	});

	test("does not remind when forking a read-only source agent with agent and workspace omitted", async () => {
		const { call } = await setupForkTask([], { offersIsolation: true });
		const scoutFile = join(sessionsDir, "scout.jsonl");
		writeFileSync(scoutFile, "");
		AgentRegistry.global().register({
			id: "caller.Scout",
			displayName: "task:readonly",
			kind: "sub",
			parentId: "caller",
			status: "idle",
			session: null,
			sessionFile: scoutFile,
		});
		const result = await call({
			context: "repo",
			tasks: [
				{ name: "ReadA", from: "caller.Scout", task: "audit file a" },
				{ name: "ReadB", from: "caller.Scout", task: "audit file b" },
			],
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).not.toContain("Not dispatched — a reminder, not a rule.");
	});

	test("prefers persisted history.agent over id displayName when checking read-only fork sources", async () => {
		const { call } = await setupForkTask([], { offersIsolation: true });
		const scoutFile = join(sessionsDir, "scout-parked.jsonl");
		writeFileSync(scoutFile, "");
		AgentRegistry.global().register({
			id: "caller.ScoutParked",
			displayName: "caller.ScoutParked",
			kind: "sub",
			parentId: "caller",
			status: "parked",
			session: null,
			sessionFile: scoutFile,
			history: { agent: "task:readonly" },
		});
		const result = await call({
			context: "repo",
			tasks: [
				{ name: "ReadParkedA", from: "caller.ScoutParked", task: "audit parked a" },
				{ name: "ReadParkedB", from: "caller.ScoutParked", task: "audit parked b" },
			],
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).not.toContain("Not dispatched — a reminder, not a rule.");
	});

	test("reports an unregistered `from` id instead of firing a spurious isolation-nudge", async () => {
		const { call } = await setupForkTask([], { offersIsolation: true });
		const result = await call({
			context: "repo",
			tasks: [
				{ name: "BadA", from: "NonExistentChild", task: "audit bad a" },
				{ name: "BadB", from: "NonExistentChild", task: "audit bad b" },
			],
		});
		expect(result.isError).toBe(true);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("no agent `NonExistentChild` is registered");
		expect(text).not.toContain("Not dispatched — a reminder, not a rule.");
	});
});

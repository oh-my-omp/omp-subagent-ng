import { afterEach, describe, expect, test } from "bun:test";
import type { AgentSession, ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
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

type Logged = { readonly level: "info" | "warn"; readonly message: string; readonly data: Record<string, unknown> | undefined };

const VERDICTS_LOG = "omp-subagent-ng fork_task verdicts";

const mainCtx = {
	agent: { kind: "main", id: "caller", name: "main", depth: 0 },
	sessionManager: { getCwd: () => "/repo", getSessionId: () => "caller-session", getSessionFile: () => "/tmp/caller-session.jsonl" },
} as unknown as ExtensionContext;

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
		expect(await h.inspect(call)).not.toBeNull();
		expect(await h.inspect(call)).not.toBeNull();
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

describe("fork_task dispatch gates after omompTool normalization", () => {
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	function setupForkTask(
		answers: ReadonlyArray<readonly [string, AskReply]>,
		options?: { readonly offersIsolation?: boolean; readonly agentName?: string; readonly agentKind?: "main" | "sub" },
	) {
		const events: string[] = [];
		const prompts: string[] = [];
		let registered: ToolDefinition | undefined;
		const pi = {
			on: (event: string) => {
				events.push(event);
			},
			registerTool: (tool: ToolDefinition) => {
				registered = tool;
			},
			getAllTools: () =>
				options?.offersIsolation
					? [
							{
								name: "task",
								parameters: { properties: { tasks: { items: { properties: { isolated: {} } } } } },
							},
						]
					: [],
			events: {},
			logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
		} as unknown as ExtensionAPI;

		const ask: DispatchAsk = () => async (_system, prompt) => {
			prompts.push(prompt);
			const hit = answers.find(([key]) => prompt.includes(key));
			return hit?.[1] ?? { kind: "text", text: "split: false\nreport-limit: false" };
		};
		registerForkTask(pi, ask);
		if (!registered) throw new Error("fork_task was not registered");

		const session = {
			sessionId: "caller-session",
			settings: Settings.isolated({ "async.enabled": true, "task.maxRecursionDepth": 2 }),
			asyncJobManager: {},
			getToolByName: (name: string) => (name === "task" ? {} : undefined),
			getPlanModeState: () => ({ enabled: false }),
			sessionManager: {
				ensureOnDisk: async () => {},
				flush: async () => {},
				getCwd: () => process.cwd(),
				getSessionId: () => "caller-session",
				getSessionFile: () => "/tmp/caller-session.jsonl",
			},
		} as unknown as AgentSession;

		AgentRegistry.global().register({
			id: "caller",
			displayName: options?.agentName ?? "caller",
			kind: options?.agentKind ?? "main",
			status: "running",
			session,
			sessionFile: "/tmp/caller-session.jsonl",
		});

		const ctx = {
			cwd: process.cwd(),
			agent: { id: "caller", name: options?.agentName ?? "main", kind: options?.agentKind ?? "main", depth: 0 },
			sessionManager: session.sessionManager,
			getAsyncJobSnapshot: () => ({ running: [] }),
		} as unknown as ExtensionContext;
		resetIsolationState(ctx);
		const call = (input: unknown) => (registered as ToolDefinition).execute("call-1", input as never, undefined, undefined, ctx);

		return { events, prompts, registered, call };
	}

	test("does not inspect on tool_call; runs inside omompTool-wrapped execute", () => {
		const { events, registered } = setupForkTask([]);
		expect(events).not.toContain("tool_call");
		expect(Reflect.get(registered, "lenientArgValidation")).toBe(true);
	});

	test.each([
		{ label: "empty string", agent: "", name: "" },
		{ label: "whitespace", agent: "  ", name: "  " },
		{ label: "null", agent: null, name: null },
	])("treats $label agent and name identically to omitting them", async ({ agent, name }) => {
		const { prompts, call } = setupForkTask([CAPPED]);
		const result = await call({
			context: "汇报不超过 50 字",
			tasks: [{ agent, name, task: "count files" }],
		});
		expect(result.isError).toBe(true);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("`item 1`");
		expect(prompts).toHaveLength(1);
	});

	test("trims whitespace around task:* agent names before matching", async () => {
		const { prompts, call } = setupForkTask([CAPPED]);
		const result = await call({
			context: "repo",
			tasks: [{ agent: "  task:low  ", name: "worker", task: "汇报不超过 50 字" }],
		});
		expect(result.isError).toBe(true);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("`worker`");
		expect(prompts).toHaveLength(1);
	});

	test("strips null/empty optional and undeclared fields without skipping batch judgment", async () => {
		const { prompts, call } = setupForkTask([CAPPED]);
		const result = await call({
			context: "repo",
			role: null,
			tasks: [
				{ agent: null, name: null, outputSchema: null, task: "ok-strip-1" },
				{ agent: "task:low", name: "flagged", outputSchema: {}, task: "汇报不超过 50 字" },
			],
		});
		expect(result.isError).toBe(true);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("`flagged`");
		expect(text).not.toContain("`item 1`");
		expect(prompts).toHaveLength(2);
	});

	test("reminds once when two fork_task writers default to shared workspace", async () => {
		const { call } = setupForkTask([], { offersIsolation: true });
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
		const { call } = setupForkTask([], { offersIsolation: true });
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

	test.each([
		{ context: null, tasks: [{ task: "汇报不超过 50 字" }] },
		{ context: "  ", tasks: [{ task: "汇报不超过 50 字" }] },
		{ context: "ok", tasks: [] },
		{ context: "ok", tasks: null },
		{ context: "ok", tasks: [{}] },
		{ context: "ok", tasks: [{ name: "" }] },
		{ context: "ok", tasks: [null] },
		{ context: "ok", tasks: [{ task: "  " }] },
		{ context: "ok", tasks: [{ task: "ok" }, {}] },
	])("refuses empty required fields and empty array elements at omompTool before report-limit runs: %j", (input) => {
		const { prompts, call } = setupForkTask([CAPPED]);
		expect(() => call(input)).toThrow('Validation failed for tool "fork_task"');
		expect(prompts).toHaveLength(0);
	});
});

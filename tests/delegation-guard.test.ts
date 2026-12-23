import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BeforeAgentStartEvent, type ExtensionContext, Settings, type ToolInfo } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import delegationGuard from "../extensions/delegation-guard/index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { hostSessions, type LogRecord, loadExtension, MAIN_AGENT, recordingLogger } from "./extension-harness.ts";

const root = mkdtempSync(join(tmpdir(), "osm-delegation-guard-"));
const sessions = hostSessions();
afterAll(() => {
	sessions.close();
	rmSync(root, { recursive: true, force: true });
});

function project(delegation: "swarm" | "direct"): string {
	const dir = join(root, delegation);
	mkdirSync(join(dir, ".omp"), { recursive: true });
	writeFileSync(join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-subagent-ng": { delegation } } }));
	return dir;
}

const tool = (name: string): ToolInfo => ({
	name,
	description: name,
	parameters: { type: "object", properties: {} },
	sourceInfo: { path: `<test:${name}>`, source: "builtin", scope: "user", origin: "top-level" },
});

const ALL = ["read", "task", "fork_task", "flow", "subagent_swarm", "swarm_message"];

async function setup(options: {
	readonly delegation: "swarm" | "direct";
	readonly tools: readonly string[];
	readonly maxDepth?: number;
	readonly disabledExtensions?: string[];
}) {
	const cwd = project(options.delegation);
	const logs: LogRecord[] = [];
	const notes: string[] = [];
	const loaded = await loadExtension(
		(api) =>
			delegationGuard(stubExtensionApi({ on: api.on, events: api.events, getAllTools: api.getAllTools, logger: recordingLogger(logs) })),
		{ cwd },
	);
	loaded.runtime.getAllTools = () => options.tools.map(tool);
	const session = sessions.create({
		settings: Settings.isolated({
			"task.maxRecursionDepth": options.maxDepth ?? 5,
			disabledExtensions: options.disabledExtensions ?? [],
		}),
	});
	AgentRegistry.global().register({ id: "Main", displayName: "Main", kind: "main", session });
	const ui = createNoOpUIContext(() => false);
	ui.notify = (message, type) => {
		notes.push(`${type ?? "info"}: ${message}`);
	};
	const main = stubExtensionContext({
		agent: MAIN_AGENT,
		cwd,
		hasUI: true,
		ui,
		model: undefined,
		sessionManager: SessionManager.inMemory(cwd),
	});
	const sub = (id: string, name: string): ExtensionContext =>
		stubExtensionContext({ agent: { kind: "sub", id, name, depth: 1, parentId: "Main" }, cwd });
	const call = (toolName: string, ctx: ExtensionContext = main) =>
		loaded.toolCall({ type: "tool_call", toolName, toolCallId: `call-${toolName}`, input: {} }, ctx);
	const spawn = async (agent: string, ctx: ExtensionContext = main) => {
		const [result] = await loaded.emit({ type: "before_subagent_spawn", agent, invocationKind: "task", patterns: [] }, ctx);
		return result;
	};
	return { loaded, main, sub, call, spawn, notes, logs };
}

describe("delegation guard", () => {
	beforeEach(() => AgentRegistry.resetGlobalForTests());
	afterEach(async () => {
		AgentRegistry.resetGlobalForTests();
		await sessions.disposeAll();
	});

	test("in swarm mode the main agent's task, fork_task and flow are refused and point at subagent_swarm", async () => {
		const { call, loaded, main, notes } = await setup({ delegation: "swarm", tools: ALL });
		await loaded.emit({ type: "session_start" }, main);
		expect(notes).toEqual([]);
		for (const name of ["task", "fork_task", "flow"]) {
			const outcome = await call(name);
			expect(outcome?.block).toBe(true);
			expect(outcome?.reason).toContain("subagent_swarm");
		}
		expect(await call("read")).toBeUndefined();
	});

	test("the task call subagent_swarm makes under its own call id launches the orchestrator; that id is refused once the call returns", async () => {
		const { loaded, main } = await setup({ delegation: "swarm", tools: ALL });
		const taskCall = (toolCallId: string) => loaded.toolCall({ type: "tool_call", toolName: "task", toolCallId, input: {} }, main);
		expect(
			await loaded.toolCall({ type: "tool_call", toolName: "subagent_swarm", toolCallId: "swarm-1", input: {} }, main),
		).toBeUndefined();

		expect(await taskCall("swarm-1")).toBeUndefined();
		expect((await taskCall("other-1"))?.block).toBe(true);

		await loaded.emit(
			{
				type: "tool_result",
				toolName: "subagent_swarm",
				toolCallId: "swarm-1",
				input: {},
				content: [],
				isError: false,
				details: undefined,
			},
			main,
		);
		expect((await taskCall("swarm-1"))?.block).toBe(true);
	});

	test("a swarm extension that did not load is reported at the first prompt, not at startup, and keeps the main agent's delegation tools blocked", async () => {
		const { call, loaded, main, notes, logs } = await setup({ delegation: "swarm", tools: ["read", "task", "fork_task", "flow"] });
		await loaded.emit({ type: "session_start" }, main);
		expect(notes).toEqual([]);

		const [reminder] = await loaded.emit({ type: "before_agent_start", reason: "prompt", prompt: "hi", systemPrompt: [] }, main);
		expect(JSON.stringify(reminder)).toContain('source=\\"omp-subagent-ng/delegation\\"');
		expect(JSON.stringify(reminder)).toContain("swarm delegation is broken");
		expect(notes).toHaveLength(1);
		expect(notes[0]).toStartWith("error: omp-subagent-ng: swarm delegation is broken in this session");
		expect(notes[0]).toContain("`subagent_swarm` (extensions/swarm/index.ts)");
		expect(logs.some((record) => record.level === "error")).toBe(true);

		const refused = await call("task");
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("stay blocked instead of falling back to direct delegation");
	});

	test("fork_task turned off through disabledExtensions leaves swarm usable; a fork_task that failed to load, or any other missing entry, is reported", async () => {
		const prompt: BeforeAgentStartEvent = { type: "before_agent_start", reason: "prompt", prompt: "hi", systemPrompt: [] };
		const withoutFork = ALL.filter((name) => name !== "fork_task");
		const disabledExtensions = ["extension-module:fork-task"];

		const light = await setup({ delegation: "swarm", tools: withoutFork, disabledExtensions });
		const [reminder] = await light.loaded.emit(prompt, light.main);
		expect(reminder).toBeUndefined();
		expect(light.notes).toEqual([]);
		const refused = await light.call("task");
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("hand the work to an orchestrator with `subagent_swarm`");
		AgentRegistry.resetGlobalForTests();

		const failed = await setup({ delegation: "swarm", tools: withoutFork });
		await failed.loaded.emit(prompt, failed.main);
		expect(failed.notes[0]).toContain("`fork_task` (extensions/fork-task/index.ts)");
		AgentRegistry.resetGlobalForTests();

		const flowMissing = await setup({
			delegation: "swarm",
			tools: withoutFork.filter((name) => name !== "flow"),
			disabledExtensions,
		});
		await flowMissing.loaded.emit(prompt, flowMissing.main);
		expect(flowMissing.notes[0]).toContain("`flow` (extensions/flow/index.ts) did not load");
		expect(flowMissing.notes[0]).not.toContain("extensions/fork-task/index.ts");
	});

	test("direct mode and a recursion cap without room for the orchestrator leave the main agent's tools alone", async () => {
		const direct = await setup({ delegation: "direct", tools: ["read", "task"] });
		await direct.loaded.emit({ type: "session_start" }, direct.main);
		expect(direct.notes).toEqual([]);
		expect(await direct.call("task")).toBeUndefined();
		expect(await direct.spawn("task:mid")).toBeUndefined();
		AgentRegistry.resetGlobalForTests();

		const capped = await setup({ delegation: "swarm", tools: ["read", "task"], maxDepth: 1 });
		await capped.loaded.emit({ type: "session_start" }, capped.main);
		expect(capped.notes).toEqual([]);
		expect(await capped.call("task")).toBeUndefined();
	});

	test("spawns: only the orchestrator starts from the main agent in swarm mode, and subagents never start an orchestrator", async () => {
		const { spawn, sub, call } = await setup({ delegation: "swarm", tools: ALL });
		expect(await spawn("swarm:orchestrator")).toBeUndefined();
		expect(await spawn("task:mid")).toMatchObject({ block: true });
		expect(await spawn("swarm:orchestrator", sub("Swarm", "swarm:orchestrator"))).toMatchObject({ block: true });
		expect(await spawn("task:low", sub("Swarm", "swarm:orchestrator"))).toBeUndefined();
		expect(await call("task", sub("Swarm", "swarm:orchestrator"))).toBeUndefined();
	});
});

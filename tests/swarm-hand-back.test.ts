import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { checkoutOf, recordPassingCheck } from "../extensions/_shared/checkout-checks.ts";
import { ORCHESTRATOR_AGENT } from "../extensions/_shared/orchestrator.ts";
import { registerFlow } from "../extensions/flow/index.ts";
import { passOf } from "../extensions/flow/journal.ts";
import type { KernelPorts } from "../extensions/flow/js-kernel.ts";
import { type Json, type Known, loadCode, PASS_TOOL } from "../extensions/flow/kernel.ts";
import { compileFlow } from "../extensions/flow/types.ts";
import { assignmentOf, type Brief, paramsSchema } from "../extensions/swarm/brief.ts";
import swarm from "../extensions/swarm/index.ts";
import { executeSwarmMessage } from "../extensions/swarm/messages.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { hostSessions, loadExtension } from "./extension-harness.ts";

const scratch = mkdtempSync(join(tmpdir(), "swarm-hand-back-"));
const sessions = hostSessions();
afterAll(() => {
	sessions.close();
	rmSync(scratch, { recursive: true, force: true });
});
afterEach(async () => {
	await sessions.disposeAll();
	AgentRegistry.resetGlobalForTests();
});

const BRIEF = {
	goal: "Round prices to cents",
	request: "金额要按分取整",
	deliverable: "Changes left in the checkout",
	aspects: ["price.ts rounding"],
	difficulty: "routine",
	stakes: "ship",
	surface: "src/price.ts",
	verify: "bun test",
	changes: "files",
} as const;

let repos = 0;

function repo(): string {
	const root = join(scratch, `repo-${++repos}`);
	Bun.spawnSync(["git", "init", "-q", root]);
	writeFileSync(join(root, "price.ts"), "export const cents = (x: number) => x;\n");
	Bun.spawnSync(["git", "-C", root, "add", "."]);
	Bun.spawnSync(["git", "-C", root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base"]);
	return root;
}

function orchestratorSession(root: string, brief: Record<string, unknown>): SessionManager {
	const manager = SessionManager.create(root, join(scratch, "sessions"));
	manager.appendSessionInit({ systemPrompt: ["System prompt"], task: assignmentOf(paramsSchema.parse(brief)), tools: ["flow", "yield"] });
	return manager;
}

const orchestratorContext = (manager: SessionManager) =>
	stubExtensionContext({
		agent: { kind: "sub", id: "Orch", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		cwd: manager.getCwd(),
		sessionManager: manager,
	});

async function finalYield(manager: SessionManager, input: Record<string, unknown> = { data: { result: "done" } }) {
	const loaded = await loadExtension(swarm, { cwd: manager.getCwd() });
	return loaded.toolCall({ type: "tool_call", toolName: "yield", toolCallId: "y-1", input }, orchestratorContext(manager));
}

type PassTool = (args: { goal: Json; results: Readonly<Record<string, Known>> }) => unknown;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

function inProcessKernel(): KernelPorts {
	const tools = new Map<string, PassTool>();
	return {
		load: async (source) => {
			const compiled = compileFlow(source);
			if (!compiled.ok) return compiled.problems.join("\n");
			await new AsyncFunction("tool", loadCode(compiled.code))((run: PassTool, { name }: { name: string }) => tools.set(name, run));
			return undefined;
		},
		pass: async (goal, results) => {
			const run = tools.get(PASS_TOOL);
			return run === undefined ? { kind: "lost" } : { kind: "passed", pass: passOf(run({ goal, results })) };
		},
	};
}

async function runInFlow(manager: SessionManager, command: string): Promise<void> {
	const jobs = new AsyncJobManager({});
	const session = sessions.create({ agentId: "Orch", sessionManager: manager, asyncJobManager: jobs });
	AgentRegistry.global().register({
		id: "Orch",
		displayName: ORCHESTRATOR_AGENT,
		kind: "sub",
		parentId: "Main",
		status: "running",
		session,
	});
	const loaded = await loadExtension((pi) => registerFlow(pi, inProcessKernel), { cwd: manager.getCwd() });
	const code = `function flow() { return sh(${JSON.stringify(command)}); }`;
	const result = await loaded.tool("flow").execute("f-1", { op: "start", code }, undefined, undefined, orchestratorContext(manager));
	expect(result.isError).not.toBe(true);
	await Promise.all(jobs.getAllJobs().map((job) => job.promise));
}

async function recordPass(manager: SessionManager): Promise<void> {
	const file = manager.getSessionFile();
	if (file === undefined) throw new Error("the session has no transcript file");
	await recordPassingCheck(file, { command: "bun test", checkout: await checkoutOf(manager.getCwd()) });
}

describe("orchestrator hand-back condition", () => {
	test("a file-changing brief with a verification refuses the final yield before any command of a flow passed", async () => {
		const outcome = await finalYield(orchestratorSession(repo(), BRIEF));
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toContain("no command run by a `flow` has exited 0");
	});

	test("a command that passed on the checkout as it stands lets the final yield through", async () => {
		const manager = orchestratorSession(repo(), BRIEF);
		await recordPass(manager);
		expect((await finalYield(manager))?.block).toBeUndefined();
	});

	test("an edit to a tracked file after the passing command voids it", async () => {
		const root = repo();
		const manager = orchestratorSession(root, BRIEF);
		await recordPass(manager);
		writeFileSync(join(root, "price.ts"), "export const cents = (x: number) => Math.round(x);\n");
		const outcome = await finalYield(manager);
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toContain("the checkout changed after the last command that passed in a `flow` (`bun test`)");
	});

	test("a new untracked file after the passing command voids it", async () => {
		const root = repo();
		const manager = orchestratorSession(root, BRIEF);
		await recordPass(manager);
		writeFileSync(join(root, "rounding.ts"), "export {};\n");
		expect((await finalYield(manager))?.block).toBe(true);
	});

	test("a rerun on the changed checkout satisfies the condition again", async () => {
		const root = repo();
		const manager = orchestratorSession(root, BRIEF);
		await recordPass(manager);
		writeFileSync(join(root, "price.ts"), "export const cents = (x: number) => Math.round(x);\n");
		await recordPass(manager);
		expect((await finalYield(manager))?.block).toBeUndefined();
	});

	test("a yield ending with an error is not held back", async () => {
		const manager = orchestratorSession(repo(), BRIEF);
		expect((await finalYield(manager, { error: "bun test cannot run: bun is not installed" }))?.block).toBeUndefined();
	});

	test("read-only briefs and file-changing briefs without a verification keep the old hand-back", async () => {
		expect((await finalYield(orchestratorSession(repo(), { ...BRIEF, changes: "none" })))?.block).toBeUndefined();
		expect(
			(await finalYield(orchestratorSession(repo(), { ...BRIEF, verify: "none — only reading can judge it" })))?.block,
		).toBeUndefined();
	});
});

describe("hand-back condition in the assignment", () => {
	test("only a file-changing brief with a verification tells the orchestrator its yield waits for a passing command", () => {
		const gated = assignmentOf(paramsSchema.parse(BRIEF));
		expect(gated).toContain("# Hand-back condition\nYour final `yield` is refused until a command run with `sh` in a `flow` has exited 0");
		expect(assignmentOf(paramsSchema.parse({ ...BRIEF, changes: "none" }))).not.toContain("Hand-back condition");
		expect(assignmentOf(paramsSchema.parse({ ...BRIEF, verify: "none" }))).not.toContain("Hand-back condition");
	});
});

describe("a command the orchestrator's flow runs", () => {
	test("a passing command releases the final yield on the checkout it ran on, and a later edit holds it again", async () => {
		const root = repo();
		const manager = orchestratorSession(root, BRIEF);
		await runInFlow(manager, "test -f price.ts");
		expect((await finalYield(manager))?.block).toBeUndefined();
		writeFileSync(join(root, "price.ts"), "export const cents = (x: number) => Math.round(x);\n");
		const outcome = await finalYield(manager);
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toContain("(`test -f price.ts`)");
	});

	test("a failing command releases nothing", async () => {
		const manager = orchestratorSession(repo(), BRIEF);
		await runInFlow(manager, "test -f missing.ts");
		const outcome = await finalYield(manager);
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toContain("no command run by a `flow` has exited 0");
	});
});

async function wrapUp(brief: Record<string, unknown>): Promise<string> {
	const main = sessions.create({ asyncJobManager: new AsyncJobManager({}) });
	AgentRegistry.global().register({ id: "Main", displayName: "Main", kind: "main", status: "running", session: main });
	AgentRegistry.global().register({
		id: "Orch",
		displayName: ORCHESTRATOR_AGENT,
		kind: "sub",
		parentId: "Main",
		status: "running",
		session: sessions.create(),
	});
	const briefsByParent = new WeakMap<object, Map<string, Brief>>([[main, new Map([["Orch", paramsSchema.parse(brief)]])]]);
	const delivered: string[] = [];
	const result = await executeSwarmMessage(
		briefsByParent,
		new Set(),
		"m-1",
		{ to: "Orch", kind: "wrap_up", content: "enough" },
		undefined,
		undefined,
		stubExtensionContext({ agent: { id: "Main", kind: "main", depth: 0, name: "Main" } }),
		{
			send: async (_to, content) => {
				delivered.push(content);
				return { content: [{ type: "text", text: "ok" }] };
			},
		},
	);
	expect(result.isError).not.toBe(true);
	expect(delivered).toHaveLength(1);
	return delivered[0] ?? "";
}

describe("wrap_up through swarm_message", () => {
	test("the orchestrator's brief decides the envelope, and neither envelope parks unverified work in open", async () => {
		const gated = await wrapUp(BRIEF);
		expect(gated).toContain("Run the brief's Verification with `sh` in a newly started `flow` on the checkout as it stands");
		AgentRegistry.resetGlobalForTests();
		const open = await wrapUp({ ...BRIEF, changes: "none" });
		expect(open).not.toContain("Run the brief's Verification");
		for (const envelope of [gated, open]) expect(envelope).not.toContain("`open`");
	});
});

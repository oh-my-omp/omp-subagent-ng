import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { checkoutOf, recordPassingCheck } from "../extensions/_shared/checkout-checks.ts";
import { ORCHESTRATOR_AGENT } from "../extensions/_shared/orchestrator.ts";
import { assignmentOf, paramsSchema } from "../extensions/swarm/brief.ts";
import swarm from "../extensions/swarm/index.ts";
import { formatTypedMessageEnvelope, parseSwarmMessage } from "../extensions/swarm/messages.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { loadExtension } from "./extension-harness.ts";

const scratch = mkdtempSync(join(tmpdir(), "swarm-hand-back-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => AgentRegistry.resetGlobalForTests());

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

async function finalYield(manager: SessionManager, input: Record<string, unknown> = { data: { result: "done" } }) {
	const loaded = await loadExtension(swarm, { cwd: manager.getCwd() });
	const ctx = stubExtensionContext({
		agent: { kind: "sub", id: "Orch", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		cwd: manager.getCwd(),
		sessionManager: manager,
	});
	return loaded.toolCall({ type: "tool_call", toolName: "yield", toolCallId: "y-1", input }, ctx);
}

async function recordPass(manager: SessionManager): Promise<void> {
	const file = manager.getSessionFile();
	if (file === undefined) throw new Error("the session has no transcript file");
	await recordPassingCheck(file, { box: "gate", command: "bun test", checkout: await checkoutOf(manager.getCwd()) });
}

describe("orchestrator hand-back condition", () => {
	test("a file-changing brief with a verification refuses the final yield before any command box passed", async () => {
		const outcome = await finalYield(orchestratorSession(repo(), BRIEF));
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toContain("no `flow` command box has exited 0");
	});

	test("a command box that passed on the checkout as it stands lets the final yield through", async () => {
		const manager = orchestratorSession(repo(), BRIEF);
		await recordPass(manager);
		expect((await finalYield(manager))?.block).toBeUndefined();
	});

	test("an edit to a tracked file after the passing box voids it", async () => {
		const root = repo();
		const manager = orchestratorSession(root, BRIEF);
		await recordPass(manager);
		writeFileSync(join(root, "price.ts"), "export const cents = (x: number) => Math.round(x);\n");
		const outcome = await finalYield(manager);
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toContain("the checkout changed after the last passing `flow` command box (`gate`: `bun test`)");
	});

	test("a new untracked file after the passing box voids it", async () => {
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
	test("only a file-changing brief with a verification tells the orchestrator its yield waits for a passing command box", () => {
		const gated = assignmentOf(paramsSchema.parse(BRIEF));
		expect(gated).toContain("# Hand-back condition\nYour final `yield` is refused until a `flow` command box has exited 0");
		expect(assignmentOf(paramsSchema.parse({ ...BRIEF, changes: "none" }))).not.toContain("Hand-back condition");
		expect(assignmentOf(paramsSchema.parse({ ...BRIEF, verify: "none" }))).not.toContain("Hand-back condition");
	});
});

describe("wrap_up for a gated orchestrator", () => {
	test("asks for the command box run instead of handing back unverified work in open", () => {
		const parsed = parseSwarmMessage({ to: "Orch", kind: "wrap_up", content: "enough" });
		if (parsed.kind !== "ok" || parsed.message.kind !== "wrap_up") throw new Error("wrap_up did not parse");
		const gated = formatTypedMessageEnvelope(parsed.message, true);
		expect(gated).toContain("Run the brief's Verification as a `flow` command box on the checkout as it stands");
		expect(gated).not.toContain("record what stayed unverified in `open`");
		expect(formatTypedMessageEnvelope(parsed.message, false)).toContain("record what stayed unverified in `open`");
	});
});

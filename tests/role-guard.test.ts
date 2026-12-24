import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { replicaFilePath } from "../extensions/_shared/fork-replica.ts";
import type { Replica } from "../extensions/fork-task/replica.ts";
import { writeReplicaFile } from "../extensions/fork-task/replica-file.ts";
import roleGuard, { readonlyModel, strictToolRefusal } from "../extensions/role-guard/index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { hostSessions, loadExtension, MAIN_AGENT } from "./extension-harness.ts";

const root = mkdtempSync(join(tmpdir(), "osm-role-guard-"));
mkdirSync(join(root, ".omp", "agents"), { recursive: true });
writeFileSync(
	join(root, ".omp", "agents", "osm-strict.md"),
	"---\nname: osm-strict\ndescription: Strict reader\ntools: read, grep\nstrictTools: true\n---\nRead and report.\n",
);
writeFileSync(
	join(root, ".omp", "agents", "osm-loose.md"),
	"---\nname: osm-loose\ndescription: Loose reader\ntools: read, grep\n---\nRead and report.\n",
);
const sessions = hostSessions();
afterAll(() => {
	sessions.close();
	rmSync(root, { recursive: true, force: true });
});
afterEach(async () => {
	AgentRegistry.resetGlobalForTests();
	await sessions.disposeAll();
});

describe("strict tool allowlist", () => {
	test("a tool-less role may only yield", () => {
		expect(strictToolRefusal("mentor:default", [], "yield", { data: "x" })).toBeUndefined();
		for (const tool of ["bash", "delete", "ask", "edit", "write", "read", "mcp__windows_mcp_powershell", "todo"]) {
			expect(strictToolRefusal("mentor:default", [], tool, {})).toContain(`\`${tool}\` is not one of its tools`);
		}
	});

	test("a read-only role keeps its declared tools and yield, and lsp only for read actions", () => {
		const declared = ["read", "grep", "glob", "find", "ast_grep", "bash", "lsp", "web_search"];
		for (const tool of [...declared.filter((name) => name !== "lsp"), "yield"]) {
			expect(strictToolRefusal("task:readonly", declared, tool, {})).toBeUndefined();
		}
		expect(strictToolRefusal("task:readonly", declared, "lsp", { action: "references", file: "a.ts" })).toBeUndefined();
		expect(strictToolRefusal("task:readonly", declared, "lsp", { action: "rename", new_name: "b" })).toContain("only to read");
		expect(strictToolRefusal("task:readonly", declared, "lsp", { action: "code_actions", apply: true })).toContain("only to read");
		for (const tool of ["eval", "edit", "write", "delete", "task", "wait"]) {
			expect(strictToolRefusal("task:readonly", declared, tool, {})).toContain("may call only");
		}
	});

	test("task:readonly takes task:low's model unless it has its own override", () => {
		expect(readonlyModel({ "task:low": "pool/low" })).toBe("pool/low");
		expect(readonlyModel({ "task:low": ["a", "b"] })).toEqual(["a", "b"]);
		expect(readonlyModel({ "task:low": "pool/low", "task:readonly": "pool/ro" })).toBeUndefined();
		expect(readonlyModel({})).toBeUndefined();
	});
});

describe("role-guard extension", () => {
	async function setup() {
		const loaded = await loadExtension((api) => roleGuard(stubExtensionApi({ on: api.on, events: api.events, logger: api.logger })), {
			cwd: root,
		});
		const sub = (name: string): ExtensionContext =>
			stubExtensionContext({
				agent: { kind: "sub", id: `Main.${name}`, name, depth: 1, parentId: "Main" },
				cwd: root,
				sessionManager: SessionManager.inMemory(root),
			});
		const call = (toolName: string, ctx: ExtensionContext) =>
			loaded.toolCall({ type: "tool_call", toolName, toolCallId: `call-${toolName}`, input: {} }, ctx);
		return { loaded, sub, call };
	}

	test("blocks undeclared tools only for agents that declare strictTools", async () => {
		const { sub, call } = await setup();
		const strict = sub("osm-strict");
		expect(await call("read", strict)).toBeUndefined();
		expect(await call("yield", strict)).toBeUndefined();
		const refused = await call("bash", strict);
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("`osm-strict` may call only `read`, `grep`, `yield`");
		expect(await call("bash", sub("osm-loose"))).toBeUndefined();
		expect(
			await call("bash", stubExtensionContext({ agent: MAIN_AGENT, cwd: root, sessionManager: SessionManager.inMemory(root) })),
		).toBeUndefined();
	});

	test("a fork:self child inherits strictTools enforcement from its replica sourceAgent", async () => {
		const { call } = await setup();
		const strictSessionFile = join(root, "fork-strict.jsonl");
		const looseSessionFile = join(root, "fork-loose.jsonl");
		const baseReplica = (sourceAgent: string): Replica => ({
			request: {
				model: { provider: "p", id: "m" },
				context: { systemPrompt: ["sys"], messages: [] },
				options: {},
			},
			systemPrompt: ["sys"],
			contextFiles: [],
			cwd: root,
			sourceModel: "p/m",
			sourceAgent,
			replay: { kind: "own" },
			inheritReasoning: true,
		});
		await writeReplicaFile(replicaFilePath(strictSessionFile), baseReplica("osm-strict"));
		await writeReplicaFile(replicaFilePath(looseSessionFile), baseReplica("osm-loose"));

		const forkCtx = (id: string, file: string): ExtensionContext =>
			stubExtensionContext({
				agent: { kind: "sub", id, name: "fork:self", depth: 2, parentId: "Main" },
				cwd: root,
				sessionManager: { getCwd: () => root, getSessionFile: () => file } as ReturnType<typeof SessionManager.inMemory>,
			});

		const strictFork = forkCtx("Main.StrictFork", strictSessionFile);
		expect(await call("read", strictFork)).toBeUndefined();
		expect(await call("yield", strictFork)).toBeUndefined();
		const refused = await call("bash", strictFork);
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("`osm-strict` may call only `read`, `grep`, `yield`");

		const looseFork = forkCtx("Main.LooseFork", looseSessionFile);
		expect(await call("bash", looseFork)).toBeUndefined();
	});

	test("spawning task:readonly without its own override routes it to task:low's model", async () => {
		const { loaded } = await setup();
		const session = sessions.create({ settings: Settings.isolated({ "task.agentModelOverrides": { "task:low": "pool/low-model" } }) });
		AgentRegistry.global().register({ id: "Main", displayName: "Main", kind: "main", session });
		const ctx = stubExtensionContext({ agent: MAIN_AGENT, cwd: root });
		const [routed] = await loaded.emit(
			{ type: "before_subagent_spawn", agent: "task:readonly", invocationKind: "task", patterns: [] },
			ctx,
		);
		expect(routed).toMatchObject({ model: "pool/low-model" });
		const [other] = await loaded.emit({ type: "before_subagent_spawn", agent: "task:low", invocationKind: "task", patterns: [] }, ctx);
		expect(other).toBeUndefined();
	});
});

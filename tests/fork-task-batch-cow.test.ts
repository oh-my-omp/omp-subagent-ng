import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AgentSession,
	type BeforeSubagentSpawnEvent,
	type BeforeSubagentSpawnEventResult,
	type ExtensionAPI,
	type ExtensionContext,
	Settings,
	type TaskItem,
	type ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { DispatchAsk } from "../extensions/_shared/dispatch-gates.ts";
import { resetIsolationState } from "../extensions/_shared/isolation-gate.ts";
import { sessionArtifactsDir } from "../extensions/_shared/session-files.ts";
import { registerForkTask } from "../extensions/fork-task/index.ts";
import { observeRequests } from "../extensions/fork-task/replica.ts";
import { parkedFilePath, readReplicaFile, replicaFilePath } from "../extensions/fork-task/replica-file.ts";

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const TEST_MODEL = {
	provider: "anthropic",
	id: "claude-sonnet-4-5",
	api: "anthropic-messages",
	name: "Claude Sonnet 4.5",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200000,
	maxTokens: 8192,
};

type Harness = {
	readonly dir: string;
	readonly callerCwd: string;
	readonly extraDir: string;
	readonly parentFile: string;
	readonly artifactsDir: string;
	readonly executeForkTask: (input: unknown) => ReturnType<ToolDefinition["execute"]>;
	readonly spawnedFiles: Map<string, string>;
};

async function createSourceTranscript(
	file: string,
	cwd: string,
	marker: string,
	options?: { readonly extraDir?: string; readonly assistantTimestamp?: number },
): Promise<SessionManager> {
	const manager = await SessionManager.open(file, path.dirname(file), undefined, { initialCwd: cwd });
	if (options?.extraDir) await manager.addWorkspaceDirectory(options.extraDir);
	manager.setSessionName(`Title ${marker}`, "user");
	manager.appendModelChange("anthropic", "claude-sonnet-4-5");
	manager.appendMessage({ role: "user", content: [{ type: "text", text: `user ${marker} ${"u".repeat(2048)}` }], timestamp: 1000 });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `assistant ${marker} ${"a".repeat(2048)}` }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 100,
			output: 50,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 150,
			cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
		},
		stopReason: "stop",
		timestamp: options?.assistantTimestamp ?? 1001,
	});
	manager.appendThinkingLevelChange("high");
	await manager.flush();
	return manager;
}

function makeFakeAgentSession(
	sessionManager: SessionManager,
	options: {
		readonly sessionId: string;
		readonly taskToolExecute?: (params: { context: string; tasks: TaskItem[] }) => Promise<unknown>;
		readonly responseTimestamp: number;
	},
): AgentSession {
	const disposers: Array<() => void> = [];
	const agent = {
		streamFn: () => ({
			result: async () => ({ role: "assistant", timestamp: options.responseTimestamp }),
		}),
	};
	const session = {
		sessionId: options.sessionId,
		settings: Settings.isolated({ "async.enabled": true, "task.maxRecursionDepth": 2 }),
		asyncJobManager: {},
		systemPrompt: ["system"],
		thinkingLevel: "high",
		agent,
		sessionManager,
		getToolByName: (name: string) =>
			name === "task" && options.taskToolExecute
				? {
						execute: async (_id: string, params: { context: string; tasks: TaskItem[] }) => options.taskToolExecute?.(params),
					}
				: undefined,
		getPlanModeState: () => ({ enabled: false }),
		addDisposer: (fn: () => void) => {
			disposers.push(fn);
		},
	} as unknown as AgentSession;
	observeRequests(session, () => {});
	void session.agent.streamFn(
		TEST_MODEL as never,
		{ systemPrompt: ["system"], messages: [{ role: "user", content: "hi", timestamp: 1000 }], tools: [] } as never,
		{ sessionId: options.sessionId } as never,
	);
	return session;
}

let tmpDir: string;
const openManagers: SessionManager[] = [];

beforeEach(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "osm-batch-cow-"));
	AgentRegistry.resetGlobalForTests();
});

afterEach(async () => {
	while (openManagers.length > 0) {
		const m = openManagers.pop();
		await m?.close().catch(() => {});
	}
	AgentRegistry.resetGlobalForTests();
	await fs.rm(tmpDir, { recursive: true, force: true });
});

async function createHarness(): Promise<Harness> {
	const callerCwd = path.join(tmpDir, "caller-cwd");
	const extraDir = path.join(tmpDir, "extra-cwd");
	await fs.mkdir(callerCwd, { recursive: true });
	await fs.mkdir(extraDir, { recursive: true });
	const parentFile = path.join(tmpDir, "parent.jsonl");
	const parentManager = await createSourceTranscript(parentFile, callerCwd, "SOURCE_CALLER", {
		extraDir,
		assistantTimestamp: 1001,
	});
	openManagers.push(parentManager);
	const artifactsDir = sessionArtifactsDir(parentFile);

	const spawnHandlers: Array<
		(event: BeforeSubagentSpawnEvent, ctx: ExtensionContext) => Promise<BeforeSubagentSpawnEventResult | undefined>
	> = [];
	let registered: ToolDefinition | undefined;
	const pi = {
		on: (
			event: string,
			handler: (event: BeforeSubagentSpawnEvent, ctx: ExtensionContext) => Promise<BeforeSubagentSpawnEventResult | undefined>,
		) => {
			if (event === "before_subagent_spawn") spawnHandlers.push(handler);
		},
		registerTool: (tool: ToolDefinition) => {
			registered = tool;
		},
		getAllTools: () => [],
		events: {},
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
	} as unknown as ExtensionAPI;

	const ask: DispatchAsk = () => async () => ({ kind: "text", text: "split: false\nreport-limit: false" });
	registerForkTask(pi, ask);
	if (!registered) throw new Error("fork_task was not registered");

	const spawnedFiles = new Map<string, string>();
	let ctx!: ExtensionContext;

	const parentSession = makeFakeAgentSession(parentManager, {
		sessionId: parentManager.getSessionId(),
		responseTimestamp: 1001,
		taskToolExecute: async (params) => {
			const progress: Array<{ index: number; id: string }> = [];
			for (const [index, task] of params.tasks.entries()) {
				const spawnKey = task.name ?? `task-${index}`;
				for (const handler of spawnHandlers) {
					const res = await handler({ invocationKind: "task", agent: task.agent, spawnKey } as BeforeSubagentSpawnEvent, ctx);
					if (res && "block" in res && res.block) throw new Error(res.reason);
				}
				spawnedFiles.set(spawnKey, path.join(artifactsDir, `${spawnKey}.jsonl`));
				progress.push({ index, id: spawnKey });
			}
			return { content: [{ type: "text", text: "dispatched" }], details: { progress }, isError: false };
		},
	});
	await Bun.sleep(5);

	AgentRegistry.global().register({
		id: "caller",
		displayName: "caller",
		kind: "main",
		status: "running",
		session: parentSession,
		sessionFile: parentFile,
	});

	ctx = {
		cwd: callerCwd,
		agent: { id: "caller", name: "main", kind: "main", depth: 0 },
		sessionManager: parentManager,
		getAsyncJobSnapshot: () => ({ running: [] }),
	} as unknown as ExtensionContext;
	resetIsolationState(ctx);

	return {
		dir: tmpDir,
		callerCwd,
		extraDir,
		parentFile,
		artifactsDir,
		spawnedFiles,
		executeForkTask: (input: unknown) => registered!.execute("call-1", input as never, undefined, undefined, ctx),
	};
}

describe("fork_task batch same-source CoW baseline reuse", () => {
	test("reuses one forkFrom baseline across N>=2 same-source non-shake tasks with mixed shared and isolated workspaces", async () => {
		const h = await createHarness();
		const forkSpy = spyOn(SessionManager, "forkFrom");
		try {
			const result = await h.executeForkTask({
				context: "batch test",
				tasks: [
					{ name: "SharedChild", task: "inspect a", workspace: "shared" },
					{ name: "IsoChildA", task: "edit b", workspace: "isolated_from_caller" },
					{ name: "IsoChildB", task: "edit c", workspace: "isolated_from_caller" },
				],
			});
			expect(result.isError).toBe(false);
			expect(forkSpy).toHaveBeenCalledTimes(1);
		} finally {
			forkSpy.mockRestore();
		}

		const stagingRoot = path.join(h.artifactsDir, ".fork-task-staging");
		const stagingRemaining = await fs.readdir(stagingRoot).catch(() => []);
		expect(stagingRemaining).toEqual([]);

		const names = ["SharedChild", "IsoChildA", "IsoChildB"] as const;
		const ids = new Set<string>();
		for (const name of names) {
			const file = h.spawnedFiles.get(name)!;
			expect(file).toBeDefined();
			const loaded = await loadSessionFile(file);
			expect(loaded.malformedRecords).toBe(0);
			expect(loaded.invalidHeader).toBe(false);
			const header = loaded.entries[0];
			expect(header?.type).toBe("session");
			if (header?.type === "session") {
				expect(header.id).toMatch(UUIDV7_RE);
				ids.add(header.id);
				if (name === "SharedChild") {
					expect(header.cwd).toBe(h.callerCwd);
					expect(header.additionalDirectories).toEqual([path.resolve(h.extraDir)]);
				} else {
					expect(header.cwd).toBe("");
					expect(header.additionalDirectories).toBeUndefined();
				}
			}
			const replica = await readReplicaFile(replicaFilePath(file));
			expect(replica?.replay.kind).toBe("prefix");
			const lastEntry = loaded.entries.at(-1);
			expect(lastEntry?.type).toBe("message");
			if (lastEntry?.type === "message" && lastEntry.message.role === "developer" && replica?.replay.kind === "prefix") {
				expect(lastEntry.id).toBe(replica.replay.notice.entryId);
				expect(lastEntry.message.timestamp).toBe(replica.replay.notice.timestamp);
				const content = typeof lastEntry.message.content === "string" ? lastEntry.message.content : "";
				if (name === "SharedChild") {
					expect(content).toContain("share the parent's working directory");
				} else {
					expect(content).toContain("isolated copy of the workspace");
				}
			} else {
				throw new Error(`expected developer forkNotice at tail for ${name}`);
			}

			const inoBefore = (await fs.stat(file)).ino;
			const opened = await SessionManager.open(file, path.dirname(file));
			opened.appendMessage({ role: "user", content: [{ type: "text", text: `turn ${name}` }], timestamp: 4000 });
			await opened.flush();
			await opened.close();
			expect((await fs.stat(file)).ino).toBe(inoBefore);
		}
		expect(ids.size).toBe(3);
	});

	test("cleans up baseline and staged directories on workspace rejection and mid-batch failure", async () => {
		const h = await createHarness();
		const forkSpy = spyOn(SessionManager, "forkFrom");
		try {
			const refused = await h.executeForkTask({
				context: "refused batch",
				tasks: [
					{ name: "OkOne", task: "a", workspace: "shared" },
					{ name: "OkTwo", task: "b", workspace: "shared" },
					{ name: "BadInherit", task: "c", workspace: "isolated_from_source" },
				],
			});
			expect(refused.isError).toBe(true);
			expect(forkSpy).toHaveBeenCalledTimes(0);
		} finally {
			forkSpy.mockRestore();
		}
		const stagingRoot = path.join(h.artifactsDir, ".fork-task-staging");
		expect(await fs.readdir(stagingRoot).catch(() => [])).toEqual([]);

		const parkedFile = path.join(h.dir, "parked.jsonl");
		const parkedManager = await createSourceTranscript(parkedFile, h.callerCwd, "SOURCE_PARKED", { assistantTimestamp: 2001 });
		await parkedManager.close();
		const parkedReqPath = parkedFilePath(parkedFile);
		await fs.mkdir(path.dirname(parkedReqPath), { recursive: true });
		await fs.writeFile(
			parkedReqPath,
			JSON.stringify({
				request: { model: TEST_MODEL, context: { systemPrompt: ["s"], messages: [], tools: [] }, options: {} },
				response: 9999,
				systemPrompt: ["s"],
				contextFiles: [],
				cwd: h.callerCwd,
			}),
		);
		AgentRegistry.global().register({
			id: "ParkedStale",
			displayName: "ParkedStale",
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: parkedFile,
		});

		const failed = await h.executeForkTask({
			context: "failing batch",
			tasks: [
				{ name: "CallerOne", task: "a", workspace: "shared" },
				{ name: "CallerTwo", task: "b", workspace: "shared" },
				{ name: "StaleOne", from: "ParkedStale", task: "c", workspace: "shared" },
				{ name: "StaleTwo", from: "ParkedStale", task: "d", workspace: "shared" },
			],
		});
		expect(failed.isError).toBe(true);
		const errText = failed.content[0]?.type === "text" ? failed.content[0].text : "";
		expect(errText).toContain("has moved past the request it kept at park");
		expect(await fs.readdir(stagingRoot).catch(() => [])).toEqual([]);
	});

	test("keeps direct stageFork path for a single task and rejects stale parked single task", async () => {
		const h = await createHarness();
		const forkSpy = spyOn(SessionManager, "forkFrom");
		try {
			const res = await h.executeForkTask({
				context: "single task",
				tasks: [{ name: "Solo", task: "check", workspace: "shared" }],
			});
			expect(res.isError).toBe(false);
			expect(forkSpy).toHaveBeenCalledTimes(1);
			const callArgs = forkSpy.mock.calls[0];
			const stagingFile = callArgs?.[4]?.sessionFile ?? "";
			expect(path.basename(path.dirname(stagingFile))).not.toStartWith("baseline-");
		} finally {
			forkSpy.mockRestore();
		}
		const soloFile = h.spawnedFiles.get("Solo")!;
		const loaded = await loadSessionFile(soloFile);
		expect(loaded.malformedRecords).toBe(0);
		expect(loaded.invalidHeader).toBe(false);

		const parkedFile = path.join(h.dir, "solo-parked.jsonl");
		const parkedManager = await createSourceTranscript(parkedFile, h.callerCwd, "SOLO_PARKED", { assistantTimestamp: 2222 });
		await parkedManager.close();
		const parkedReqPath = parkedFilePath(parkedFile);
		await fs.mkdir(path.dirname(parkedReqPath), { recursive: true });
		await fs.writeFile(
			parkedReqPath,
			JSON.stringify({
				request: { model: TEST_MODEL, context: { systemPrompt: ["s"], messages: [], tools: [] }, options: {} },
				response: 8888,
				systemPrompt: ["s"],
				contextFiles: [],
				cwd: h.callerCwd,
			}),
		);
		AgentRegistry.global().register({
			id: "SoloStale",
			displayName: "SoloStale",
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: parkedFile,
		});
		const staleRes = await h.executeForkTask({
			context: "single stale parked",
			tasks: [{ name: "SoloStaleChild", from: "SoloStale", task: "check", workspace: "shared" }],
		});
		expect(staleRes.isError).toBe(true);
		const staleText = staleRes.content[0]?.type === "text" ? staleRes.content[0].text : "";
		expect(staleText).toContain("has moved past the request it kept at park");

		const shakeForkSpy = spyOn(SessionManager, "forkFrom");
		try {
			await h.executeForkTask({
				context: "shake tasks do not share non-shake baseline",
				tasks: [
					{ name: "ShakeOne", task: "a", workspace: "shared", shake: true },
					{ name: "ShakeTwo", task: "b", workspace: "shared", shake: true },
				],
			});
			expect(shakeForkSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
			for (const call of shakeForkSpy.mock.calls) {
				const stagingFile = call[4]?.sessionFile ?? "";
				expect(path.basename(path.dirname(stagingFile))).not.toStartWith("baseline-");
			}
		} finally {
			shakeForkSpy.mockRestore();
		}
		const stagingRoot = path.join(h.artifactsDir, ".fork-task-staging");
		expect(await fs.readdir(stagingRoot).catch(() => [])).toEqual([]);
	});

	test("isolates shared baselines per source.file in a multi-source batch without cross-contamination", async () => {
		const h = await createHarness();
		const peerFile = path.join(h.dir, "peer.jsonl");
		const peerManager = await createSourceTranscript(peerFile, h.callerCwd, "SOURCE_PEER", { assistantTimestamp: 3001 });
		openManagers.push(peerManager);
		const peerSession = makeFakeAgentSession(peerManager, {
			sessionId: peerManager.getSessionId(),
			responseTimestamp: 3001,
		});
		await Bun.sleep(5);
		AgentRegistry.global().register({
			id: "PeerAgent",
			displayName: "PeerAgent",
			kind: "sub",
			status: "running",
			session: peerSession,
			sessionFile: peerFile,
		});

		const forkSpy = spyOn(SessionManager, "forkFrom");
		try {
			const result = await h.executeForkTask({
				context: "multi source",
				tasks: [
					{ name: "CallerA", task: "a", workspace: "shared" },
					{ name: "PeerA", from: "PeerAgent", task: "b", workspace: "shared" },
					{ name: "CallerB", task: "c", workspace: "isolated_from_caller" },
					{ name: "PeerB", from: "PeerAgent", task: "d", workspace: "isolated_from_caller" },
				],
			});
			expect(result.isError).toBe(false);
			expect(forkSpy).toHaveBeenCalledTimes(2);
		} finally {
			forkSpy.mockRestore();
		}

		for (const name of ["CallerA", "CallerB"]) {
			const text = await fs.readFile(h.spawnedFiles.get(name)!, "utf8");
			expect(text).toContain("SOURCE_CALLER");
			expect(text).not.toContain("SOURCE_PEER");
		}
		for (const name of ["PeerA", "PeerB"]) {
			const text = await fs.readFile(h.spawnedFiles.get(name)!, "utf8");
			expect(text).toContain("SOURCE_PEER");
			expect(text).not.toContain("SOURCE_CALLER");
		}
		const stagingRoot = path.join(h.artifactsDir, ".fork-task-staging");
		expect(await fs.readdir(stagingRoot).catch(() => [])).toEqual([]);
	});
});

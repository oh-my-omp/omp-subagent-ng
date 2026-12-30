import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompactionEntry, EphemeralTurnOptions, SessionEntry, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { FORK_AGENT, ORCHESTRATOR_AGENT } from "../extensions/_shared/orchestrator.ts";
import { parseHarvestReply, runHarvest } from "../extensions/orchestrator-kb/harvest.ts";
import { installOrchestratorKb, ORCHESTRATOR_KB_SOURCE } from "../extensions/orchestrator-kb/index.ts";
import { collectDispatchLedger, createSessionSignals } from "../extensions/orchestrator-kb/ledger.ts";
import { commitKbPatch, readGlobalTipsStore, readModelStore, readProjectTipsStore } from "../extensions/orchestrator-kb/store.ts";
import { getSharedCompactCoordinator } from "../omomp-shared/compact-handoff.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { hostSessions, loadExtension, MAIN_AGENT } from "./extension-harness.ts";

const sessions = hostSessions();
const tempDirs: string[] = [];
const registeredIds: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await sessions.disposeAll();
	registeredIds.splice(0);
	AgentRegistry.resetGlobalForTests();
	getSharedCompactCoordinator().resetForTest();
});

afterAll(() => {
	sessions.close();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function registerAgent(input: RegisterInput): void {
	registeredIds.push(input.id);
	AgentRegistry.global().register(input);
}

function makeChildTranscript(
	dir: string,
	name: string,
	options: {
		agent: string;
		requestedModel: string;
		actualModel: string;
		fallback?: boolean;
		turns?: number;
		compactions?: number;
		judgeBounce?: boolean;
	},
): string {
	const file = join(dir, `${name}.jsonl`);
	const lines: string[] = [
		JSON.stringify({
			type: "session_init",
			id: "e1",
			parentId: null,
			timestamp: new Date(1000).toISOString(),
			agent: options.agent,
			resolvedModel: options.requestedModel,
			task: "slice",
		}),
	];
	if (options.fallback) {
		lines.push(
			JSON.stringify({
				type: "model_change",
				id: "e2",
				parentId: "e1",
				timestamp: new Date(1100).toISOString(),
				provider: "anthropic",
				modelId: options.actualModel,
				resolvedModelIsFallback: true,
			}),
		);
	}
	for (let i = 0; i < (options.compactions ?? 0); i += 1) {
		lines.push(
			JSON.stringify({
				type: "compaction",
				id: `c${i}`,
				parentId: "e1",
				timestamp: new Date(1200 + i).toISOString(),
				summary: "s",
				firstKeptEntryId: "e1",
				tokensBefore: 1000,
			}),
		);
	}
	for (let i = 0; i < (options.turns ?? 1); i += 1) {
		lines.push(
			JSON.stringify({
				type: "message",
				id: `m${i}`,
				parentId: "e1",
				timestamp: new Date(1300 + i).toISOString(),
				message: {
					role: "assistant",
					provider: "anthropic",
					model: options.actualModel,
					api: "anthropic-messages",
					content: [{ type: "text", text: "done" }],
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1300 + i,
				},
			}),
		);
	}
	if (options.judgeBounce) {
		lines.push(
			JSON.stringify({
				type: "message",
				id: "j1",
				parentId: "m0",
				timestamp: new Date(1400).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "yield",
					isError: true,
					content: [{ type: "text", text: "完成度鉴定：缺少验证，yield 被退回。" }],
					timestamp: 1400,
				},
			}),
		);
	}
	writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
	return file;
}

describe("orchestrator-kb objective dispatch ledger and harvest", () => {
	test("collectDispatchLedger extracts actual executed model, fallback flag, turns, compactions and judge bounces", () => {
		const dir = makeTempDir("kb-ledger-");
		const file = makeChildTranscript(dir, "child-1", {
			agent: "task:low",
			requestedModel: "deepseek-v4.1-flash",
			actualModel: "claude-sonnet-5-6",
			fallback: true,
			turns: 3,
			compactions: 1,
			judgeBounce: true,
		});
		registerAgent({
			id: "Swarm.Child1",
			kind: "sub",
			parentId: "Swarm",
			displayName: "task:low",
			status: "parked",
			session: null,
			sessionFile: file,
			createdAt: 1000,
		});

		const signals = createSessionSignals();
		const ledger = collectDispatchLedger("Swarm", new Set(), signals);
		expect(ledger.hasActivity).toBe(true);
		expect(ledger.hasHighSignal).toBe(true);
		expect(ledger.settledChildren.length).toBe(1);
		expect(ledger.settledChildren[0]).toEqual({
			id: "Swarm.Child1",
			agent: "task:low",
			requestedModel: "deepseek-v4.1-flash",
			actualModels: ["claude-sonnet-5-6"],
			fallback: true,
			status: "done",
			turns: 3,
			compactions: 1,
			judgeBounces: 1,
		});
	});

	test("runHarvest calls side-turn with minimizeEffort and commits model + global/project downgraded tips", async () => {
		const kbRoot = makeTempDir("kb-harvest-");
		const projectRoot = makeTempDir("kb-harvest-proj-");
		const seenOptions: EphemeralTurnOptions[] = [];

		const outcome = await runHarvest({
			ledger: {
				settledChildren: [
					{
						id: "Swarm.C1",
						agent: "task:low",
						requestedModel: "deepseek-v4.1-flash",
						actualModels: ["claude-sonnet-5-6"],
						fallback: true,
						status: "done",
						turns: 2,
						compactions: 0,
						judgeBounces: 0,
					},
				],
				killedIds: [],
				flowCompleted: 0,
				flowFailed: 0,
				dispatchedCount: 1,
				hasActivity: true,
				hasHighSignal: true,
			},
			location: { kbRoot, projectRoot },
			timeoutMs: 5_000,
			now: 5_000,
			runSideTurn: async (opts) => {
				seenOptions.push(opts);
				return {
					replyText: JSON.stringify({
						modelOps: [{ op: "add", modelId: "claude-sonnet-5-6", text: "核对误报极少且附行号" }],
						tipOps: [
							{ op: "add", scope: "global", topic: "核对", text: "核对与实现使用不同模型并核查实际模型" },
							{ op: "add", scope: "global", topic: "测试", text: "不许在本机跑测试，测试放远端主机执行" },
						],
					}),
				};
			},
		});

		expect(outcome.kind).toBe("committed");
		expect(seenOptions.length).toBe(1);
		expect(seenOptions[0]?.minimizeEffort).toBe(true);
		expect(seenOptions[0]?.readTools).toBeUndefined();
		expect(seenOptions[0]?.promptText).toContain('"fallback": true');
		expect(seenOptions[0]?.promptText).toContain("claude-sonnet-5-6");

		expect(readModelStore(kbRoot).models["claude-sonnet-5-6"]?.entries[0]?.text).toBe("核对误报极少且附行号");
		expect(readGlobalTipsStore(kbRoot).topics.核对?.[0]?.text).toBe("核对与实现使用不同模型并核查实际模型");
		expect(readGlobalTipsStore(kbRoot).topics.测试).toBeUndefined();
		expect(readProjectTipsStore(projectRoot, kbRoot).topics.测试?.[0]?.text).toBe("不许在本机跑测试，测试放远端主机执行");
		expect(parseHarvestReply("NOOP")).toEqual({ kind: "noop" });
	});
});

describe("orchestrator-kb Turn-1 injection, post-compact handoff and harvest timings", () => {
	test("Turn-1 injects once for scheduler, stays silent when empty, and never injects for leaf subagents or fork:self", async () => {
		const kbRoot = makeTempDir("kb-t1-");
		const cwd = makeTempDir("kb-t1-repo-");
		const orchSession = sessions.create({ agentId: "Swarm" });
		const forkSession = sessions.create({ agentId: "Swarm.Fork" });
		const leafSession = sessions.create({ agentId: "Swarm.Worker" });

		registerAgent({
			id: "Swarm",
			kind: "sub",
			parentId: "Main",
			displayName: ORCHESTRATOR_AGENT,
			status: "running",
			session: orchSession,
			sessionFile: null,
			createdAt: 100,
		});
		registerAgent({
			id: "Swarm.Fork",
			kind: "sub",
			parentId: "Swarm",
			displayName: FORK_AGENT,
			status: "running",
			session: forkSession,
			sessionFile: null,
			createdAt: 101,
		});
		registerAgent({
			id: "Swarm.Worker",
			kind: "sub",
			parentId: "Swarm",
			displayName: "task:low",
			status: "running",
			session: leafSession,
			sessionFile: null,
			createdAt: 102,
		});

		const loaded = await loadExtension((pi) =>
			installOrchestratorKb(pi, {
				kbRoot,
				resolveActiveModels: async () => new Set(["claude-sonnet-5-6"]),
			}),
		);

		const orchCtx = stubExtensionContext({
			cwd,
			model: undefined,
			sessionManager: orchSession.sessionManager,
			agent: { kind: "sub", id: "Swarm", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		});
		const forkCtx = stubExtensionContext({
			cwd,
			model: undefined,
			sessionManager: forkSession.sessionManager,
			agent: { kind: "sub", id: "Swarm.Fork", name: FORK_AGENT, depth: 2, parentId: "Swarm" },
		});
		const leafCtx = stubExtensionContext({
			cwd,
			model: undefined,
			sessionManager: leafSession.sessionManager,
			agent: { kind: "sub", id: "Swarm.Worker", name: "task:low", depth: 2, parentId: "Swarm" },
		});

		const emptyResult = await loaded.emit({ type: "before_agent_start", prompt: "go", systemPrompt: [], reason: "prompt" }, orchCtx);
		expect(emptyResult.every((r) => r === undefined)).toBe(true);

		commitKbPatch(
			{
				modelOps: [{ op: "add", modelId: "claude-sonnet-5-6", text: "核对首选且误报很少" }],
				tipOps: [{ op: "add", scope: "global", topic: "派工", text: "先做小探针再扇出" }],
			},
			{ kbRoot, projectRoot: cwd },
			1_000,
		);

		const turn1 = await loaded.emit({ type: "before_agent_start", prompt: "go", systemPrompt: [], reason: "prompt" }, orchCtx);
		const injected = turn1.find(
			(r): r is { message: { customType: string; content: string; display: boolean; attribution: string } } =>
				typeof r === "object" && r !== null && "message" in r,
		);
		expect(injected).toBeDefined();
		expect(injected?.message.customType).toBe(ORCHESTRATOR_KB_SOURCE);
		expect(injected?.message.display).toBe(false);
		expect(injected?.message.attribution).toBe("agent");
		expect(injected?.message.content).toContain(`<system-reminder source="${ORCHESTRATOR_KB_SOURCE}">`);
		expect(injected?.message.content).toContain("核对首选且误报很少");

		orchSession.sessionManager.appendCustomMessageEntry(ORCHESTRATOR_KB_SOURCE, injected!.message.content, false, undefined, "agent");

		const turn2 = await loaded.emit({ type: "before_agent_start", prompt: "next", systemPrompt: [], reason: "prompt" }, orchCtx);
		expect(turn2.every((r) => r === undefined)).toBe(true);

		const forkRes = await loaded.emit({ type: "before_agent_start", prompt: "leaf", systemPrompt: [], reason: "prompt" }, forkCtx);
		expect(forkRes.every((r) => r === undefined)).toBe(true);

		const leafRes = await loaded.emit({ type: "before_agent_start", prompt: "leaf", systemPrompt: [], reason: "prompt" }, leafCtx);
		expect(leafRes.every((r) => r === undefined)).toBe(true);

		const compactionEntry: CompactionEntry = {
			type: "compaction",
			id: "cmp-leaf",
			parentId: null,
			timestamp: new Date(3000).toISOString(),
			summary: "summary",
			firstKeptEntryId: "k1",
			tokensBefore: 1000,
		};
		for (const [session, ctx] of [
			[forkSession, forkCtx],
			[leafSession, leafCtx],
		] as const) {
			const orig = session.sessionManager.getBranch.bind(session.sessionManager);
			session.sessionManager.getBranch = () => [...orig(), compactionEntry] as SessionEntry[];
			expect(getSharedCompactCoordinator().dueHandoffs(ctx)).toEqual([]);
		}
	});

	test("pre-compact harvest commits new lesson, invalidates prepared compact snapshot, and post-compact handoff re-injects latest snapshot", async () => {
		const kbRoot = makeTempDir("kb-compact-");
		const cwd = makeTempDir("kb-compact-repo-");
		const transcriptDir = makeTempDir("kb-compact-tx-");
		const orchSession = sessions.create({ agentId: "Swarm" });
		let sideCalls = 0;

		registerAgent({
			id: "Swarm",
			kind: "sub",
			parentId: "Main",
			displayName: ORCHESTRATOR_AGENT,
			status: "running",
			session: orchSession,
			sessionFile: null,
			createdAt: 100,
		});
		const childFile = makeChildTranscript(transcriptDir, "c1", {
			agent: "task:low",
			requestedModel: "deepseek-v4.1-flash",
			actualModel: "deepseek-v4.1-flash",
			turns: 2,
		});
		registerAgent({
			id: "Swarm.C1",
			kind: "sub",
			parentId: "Swarm",
			displayName: "task:low",
			status: "parked",
			session: null,
			sessionFile: childFile,
			createdAt: 110,
		});

		const loaded = await loadExtension((pi) =>
			installOrchestratorKb(pi, {
				kbRoot,
				resolveActiveModels: async () => new Set(["deepseek-v4.1-flash"]),
				runSideTurnForSession: () => async () => {
					sideCalls += 1;
					return {
						replyText: JSON.stringify({
							modelOps: [{ op: "add", modelId: "deepseek-v4.1-flash", text: "设计给定时实现准确且便宜" }],
						}),
					};
				},
			}),
		);

		const orchCtx = stubExtensionContext({
			cwd,
			model: undefined,
			sessionManager: orchSession.sessionManager,
			agent: { kind: "sub", id: "Swarm", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		});

		await loaded.emit({ type: "session_start" }, orchCtx);
		const ac = new AbortController();
		await loaded.emit(
			{
				type: "session_before_compact",
				preparation: {
					messagesToSummarize: [],
					turnPrefixMessages: [],
					recentMessages: [],
					fileOps: { read: new Set(), edited: new Set(), written: new Set() },
					firstKeptEntryId: "k1",
					tokensBefore: 1000,
				},
				branchEntries: [],
				signal: ac.signal,
			} as unknown as Parameters<typeof loaded.emit>[0],
			orchCtx,
		);

		expect(sideCalls).toBe(1);
		expect(readModelStore(kbRoot).models["deepseek-v4.1-flash"]?.entries[0]?.text).toBe("设计给定时实现准确且便宜");

		const coordinator = getSharedCompactCoordinator();
		const compactResult = coordinator.handleCompacting({ type: "session.compacting", sessionId: "s1", messages: [] }, orchCtx);
		expect(compactResult.context?.some((line) => line.includes(`harness-provided [${ORCHESTRATOR_KB_SOURCE}]`))).toBe(true);

		const compactionEntry: CompactionEntry = {
			type: "compaction",
			id: "cmp-1",
			parentId: null,
			timestamp: new Date(2000).toISOString(),
			summary: "summary",
			firstKeptEntryId: "k1",
			tokensBefore: 1000,
		};
		const origGetBranch = orchSession.sessionManager.getBranch.bind(orchSession.sessionManager);
		orchSession.sessionManager.getBranch = () => [...origGetBranch(), compactionEntry] as SessionEntry[];

		const due = coordinator.dueHandoffs(orchCtx);
		expect(due.length).toBe(1);
		expect(due[0]).toContain("设计给定时实现准确且便宜");
		expect(due[0]).toContain(`<system-reminder source="${ORCHESTRATOR_KB_SOURCE}">`);
	});

	test("milestone agent_end and terminal yield trigger harvest while zero-dispatch sessions trigger zero side turns", async () => {
		const kbRoot = makeTempDir("kb-timing-");
		const cwd = makeTempDir("kb-timing-repo-");
		const txDir = makeTempDir("kb-timing-tx-");
		const mainSession = sessions.create({ agentId: "Main" });
		const orchSession = sessions.create({ agentId: "Swarm" });
		let clock = 10_000;
		const calls: string[] = [];

		registerAgent({
			id: "Main",
			kind: "main",
			displayName: "main",
			status: "running",
			session: mainSession,
			sessionFile: null,
			createdAt: 10,
		});
		registerAgent({
			id: "Swarm",
			kind: "sub",
			parentId: "Main",
			displayName: ORCHESTRATOR_AGENT,
			status: "running",
			session: orchSession,
			sessionFile: null,
			createdAt: 20,
		});

		const loaded = await loadExtension((pi) =>
			installOrchestratorKb(pi, {
				kbRoot,
				now: () => clock,
				idleCooldownMs: 1_000,
				milestoneSettledThreshold: 2,
				runSideTurnForSession: (session) => async () => {
					calls.push(session.getAgentId() ?? "");
					return {
						replyText: JSON.stringify({
							tipOps: [{ op: "add", scope: "global", topic: "核对", text: "核对前先确认实际模型" }],
						}),
					};
				},
			}),
		);

		const mainCtx = stubExtensionContext({ cwd, model: undefined, sessionManager: mainSession.sessionManager, agent: MAIN_AGENT });
		const orchCtx = stubExtensionContext({
			cwd,
			model: undefined,
			sessionManager: orchSession.sessionManager,
			agent: { kind: "sub", id: "Swarm", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		});

		await loaded.emit({ type: "session_start" }, mainCtx);
		await loaded.emit({ type: "session_start" }, orchCtx);

		await loaded.emit({ type: "agent_end", messages: [] }, orchCtx);
		await Bun.sleep(10);
		expect(calls).toEqual([]);

		for (const id of ["Main.W1", "Main.W2", "Swarm.W1", "Swarm.W2"]) {
			const file = makeChildTranscript(txDir, id, {
				agent: "task:low",
				requestedModel: "claude-haiku-5-5",
				actualModel: "claude-haiku-5-5",
			});
			registerAgent({
				id,
				kind: "sub",
				parentId: id.split(".")[0],
				displayName: "task:low",
				status: "parked",
				session: null,
				sessionFile: file,
				createdAt: 30,
			});
		}
		await loaded.emit({ type: "agent_end", messages: [] }, mainCtx);
		await Bun.sleep(20);
		expect(calls).toEqual([]);
		await loaded.emit({ type: "agent_end", messages: [] }, orchCtx);
		await Bun.sleep(20);
		expect(calls).toEqual(["Swarm"]);

		const child3 = makeChildTranscript(txDir, "Swarm.W3", {
			agent: "task:mid",
			requestedModel: "claude-sonnet-5-6",
			actualModel: "claude-sonnet-5-6",
		});
		registerAgent({
			id: "Swarm.W3",
			kind: "sub",
			parentId: "Swarm",
			displayName: "task:mid",
			status: "parked",
			session: null,
			sessionFile: child3,
			createdAt: 40,
		});
		clock += 5_000;
		const yieldResult: ToolResultEvent = {
			type: "tool_result",
			toolCallId: "y1",
			toolName: "yield",
			input: { data: { result: "done", evidence: "ok", open: "" } },
			content: [{ type: "text", text: "ok" }],
			isError: false,
			details: undefined,
		};
		await loaded.emit(yieldResult, orchCtx);
		await Bun.sleep(20);
		expect(calls).toEqual(["Swarm", "Swarm"]);
	});

	test("background flow completion and throw are recorded in ledger and trigger agent_end harvest", async () => {
		const kbRoot = makeTempDir("kb-flow-");
		const cwd = makeTempDir("kb-flow-repo-");
		const jobManager = new AsyncJobManager({ onJobComplete: () => {} });
		const orchSession = sessions.create({ agentId: "Swarm", asyncJobManager: jobManager });
		const prompts: string[] = [];

		registerAgent({
			id: "Swarm",
			kind: "sub",
			parentId: "Main",
			displayName: ORCHESTRATOR_AGENT,
			status: "running",
			session: orchSession,
			sessionFile: null,
			createdAt: 10,
		});

		const loaded = await loadExtension((pi) =>
			installOrchestratorKb(pi, {
				kbRoot,
				idleCooldownMs: 0,
				runSideTurnForSession: () => async (opts) => {
					prompts.push(opts.promptText);
					return {
						replyText: JSON.stringify({
							tipOps: [{ op: "add", scope: "global", topic: "工具边界", text: "flow 结束结果自动汇总" }],
						}),
					};
				},
			}),
		);

		const orchCtx = stubExtensionContext({
			cwd,
			model: undefined,
			sessionManager: orchSession.sessionManager,
			agent: { kind: "sub", id: "Swarm", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		});
		await loaded.emit({ type: "session_start" }, orchCtx);

		const doneJobId = jobManager.register("task", "flow", async () => "flow finished; it returned:\n[]", {
			id: "flow",
			ownerId: "Swarm",
		});
		await jobManager.getJob(doneJobId)?.promise;
		await loaded.emit({ type: "agent_end", messages: [] }, orchCtx);
		await Bun.sleep(20);
		expect(prompts.length).toBe(1);
		expect(prompts[0]).toContain('"flowCompleted": 1');
		expect(prompts[0]).toContain('"flowFailed": 0');

		const threwJobId = jobManager.register("task", "flow", async () => "flow THREW: boom", {
			id: "flow",
			ownerId: "Swarm",
		});
		await jobManager.getJob(threwJobId)?.promise;
		await loaded.emit({ type: "agent_end", messages: [] }, orchCtx);
		await Bun.sleep(20);
		expect(prompts.length).toBe(2);
		expect(prompts[1]).toContain('"flowFailed": 1');
		expect(prompts[1]).toContain('"hasHighSignal": true');
	});

	test("session_before_compact respects timeout and abort signal even when reusing in-flight idle harvest, and leaf subagents trigger zero side turns", async () => {
		const kbRoot = makeTempDir("kb-abort-");
		const cwd = makeTempDir("kb-abort-repo-");
		const txDir = makeTempDir("kb-abort-tx-");
		const orchSession = sessions.create({ agentId: "Swarm" });
		const leafSession = sessions.create({ agentId: "Swarm.Leaf" });
		const sideTurnRelease = Promise.withResolvers<{ replyText: string }>();
		const calledBy: string[] = [];

		registerAgent({
			id: "Swarm",
			kind: "sub",
			parentId: "Main",
			displayName: ORCHESTRATOR_AGENT,
			status: "running",
			session: orchSession,
			sessionFile: null,
			createdAt: 10,
		});
		registerAgent({
			id: "Swarm.Leaf",
			kind: "sub",
			parentId: "Swarm",
			displayName: "task:low",
			status: "running",
			session: leafSession,
			sessionFile: null,
			createdAt: 15,
		});
		const childFile = makeChildTranscript(txDir, "Swarm.C1", {
			agent: "task:low",
			requestedModel: "deepseek-v4.1-flash",
			actualModel: "claude-sonnet-5-6",
			fallback: true,
		});
		registerAgent({
			id: "Swarm.C1",
			kind: "sub",
			parentId: "Swarm",
			displayName: "task:low",
			status: "parked",
			session: null,
			sessionFile: childFile,
			createdAt: 20,
		});

		const loaded = await loadExtension((pi) =>
			installOrchestratorKb(pi, {
				kbRoot,
				idleCooldownMs: 0,
				preCompactTimeoutMs: 40,
				idleTimeoutMs: 5_000,
				runSideTurnForSession: (session) => async () => {
					calledBy.push(session.getAgentId() ?? "");
					return sideTurnRelease.promise;
				},
			}),
		);

		const orchCtx = stubExtensionContext({
			cwd,
			model: undefined,
			sessionManager: orchSession.sessionManager,
			agent: { kind: "sub", id: "Swarm", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		});
		const leafCtx = stubExtensionContext({
			cwd,
			model: undefined,
			sessionManager: leafSession.sessionManager,
			agent: { kind: "sub", id: "Swarm.Leaf", name: "task:low", depth: 2, parentId: "Swarm" },
		});

		await loaded.emit({ type: "session_start" }, orchCtx);
		await loaded.emit({ type: "session_start" }, leafCtx);

		await loaded.emit({ type: "agent_end", messages: [] }, leafCtx);
		await loaded.emit(
			{
				type: "session_before_compact",
				preparation: {
					messagesToSummarize: [],
					turnPrefixMessages: [],
					recentMessages: [],
					fileOps: { read: new Set(), edited: new Set(), written: new Set() },
					firstKeptEntryId: "k1",
					tokensBefore: 1000,
				},
				branchEntries: [],
				signal: new AbortController().signal,
			} as unknown as Parameters<typeof loaded.emit>[0],
			leafCtx,
		);
		expect(calledBy).toEqual([]);

		await loaded.emit({ type: "agent_end", messages: [] }, orchCtx);
		await Bun.sleep(10);
		expect(calledBy).toEqual(["Swarm"]);

		const startTimeout = Date.now();
		await loaded.emit(
			{
				type: "session_before_compact",
				preparation: {
					messagesToSummarize: [],
					turnPrefixMessages: [],
					recentMessages: [],
					fileOps: { read: new Set(), edited: new Set(), written: new Set() },
					firstKeptEntryId: "k1",
					tokensBefore: 1000,
				},
				branchEntries: [],
				signal: new AbortController().signal,
			} as unknown as Parameters<typeof loaded.emit>[0],
			orchCtx,
		);
		expect(Date.now() - startTimeout).toBeLessThan(500);

		const aborted = new AbortController();
		aborted.abort();
		const startAbort = Date.now();
		await loaded.emit(
			{
				type: "session_before_compact",
				preparation: {
					messagesToSummarize: [],
					turnPrefixMessages: [],
					recentMessages: [],
					fileOps: { read: new Set(), edited: new Set(), written: new Set() },
					firstKeptEntryId: "k1",
					tokensBefore: 1000,
				},
				branchEntries: [],
				signal: aborted.signal,
			} as unknown as Parameters<typeof loaded.emit>[0],
			orchCtx,
		);
		expect(Date.now() - startAbort).toBeLessThan(100);

		sideTurnRelease.resolve({ replyText: "{}" });
		await Bun.sleep(10);
	});

	test("an orchestrator retains compact-handoff state after an in-process child loads orchestratorKb", async () => {
		const kbRoot = makeTempDir("kb-multi-inst-");
		const cwd = makeTempDir("kb-multi-inst-repo-");
		commitKbPatch(
			{
				modelOps: [{ op: "add", modelId: "claude-sonnet-5-6", text: "父会话 compact 后仍可见" }],
			},
			{ kbRoot, projectRoot: cwd },
			1_000,
		);

		const parentSession = sessions.create({ agentId: "MainParent" });
		const childSession = sessions.create({ agentId: "MainParent.Leaf" });
		registerAgent({
			id: "MainParent",
			kind: "sub",
			displayName: ORCHESTRATOR_AGENT,
			status: "running",
			session: parentSession,
			sessionFile: null,
			createdAt: 10,
		});
		registerAgent({
			id: "MainParent.Leaf",
			kind: "sub",
			parentId: "MainParent",
			displayName: "task:low",
			status: "running",
			session: childSession,
			sessionFile: null,
			createdAt: 20,
		});

		const parentLoaded = await loadExtension((pi) =>
			installOrchestratorKb(pi, {
				kbRoot,
				resolveActiveModels: async () => new Set(["claude-sonnet-5-6"]),
			}),
		);
		const parentCtx = stubExtensionContext({
			cwd,
			model: undefined,
			sessionManager: parentSession.sessionManager,
			agent: { kind: "sub", id: "MainParent", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		});
		await parentLoaded.emit({ type: "session_start" }, parentCtx);

		const childLoaded = await loadExtension((pi) =>
			installOrchestratorKb(pi, {
				kbRoot: makeTempDir("kb-other-"),
				resolveActiveModels: async () => new Set(),
			}),
		);
		const childCtx = stubExtensionContext({
			cwd,
			model: undefined,
			sessionManager: childSession.sessionManager,
			agent: { kind: "sub", id: "MainParent.Leaf", name: "task:low", depth: 1, parentId: "MainParent" },
		});
		await childLoaded.emit({ type: "session_start" }, childCtx);

		const coordinator = getSharedCompactCoordinator();
		const compactionEntry: CompactionEntry = {
			type: "compaction",
			id: "cmp-parent",
			parentId: null,
			timestamp: new Date(2_000).toISOString(),
			summary: "summary",
			firstKeptEntryId: "k1",
			tokensBefore: 1000,
		};
		const origParentBranch = parentSession.sessionManager.getBranch.bind(parentSession.sessionManager);
		parentSession.sessionManager.getBranch = () => [...origParentBranch(), compactionEntry] as SessionEntry[];
		const origChildBranch = childSession.sessionManager.getBranch.bind(childSession.sessionManager);
		childSession.sessionManager.getBranch = () => [...origChildBranch(), compactionEntry] as SessionEntry[];

		const parentDue = coordinator.dueHandoffs(parentCtx);
		expect(parentDue.length).toBe(1);
		expect(parentDue[0]).toContain("父会话 compact 后仍可见");
		expect(parentDue[0]).toContain(`<system-reminder source="${ORCHESTRATOR_KB_SOURCE}">`);

		expect(coordinator.dueHandoffs(childCtx)).toEqual([]);
	});
});

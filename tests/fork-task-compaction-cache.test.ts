import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import {
	AgentSession,
	convertToLlm,
	type ExtensionAgentIdentity,
	type ExtensionFactory,
	ModelRegistry,
	SessionManager,
	Settings,
	z,
} from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { wrapRegisteredTool } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { DispatchAsk } from "../extensions/_shared/dispatch-gates.ts";
import { FORK_AGENT } from "../extensions/_shared/orchestrator.ts";
import { sessionArtifactsDir } from "../extensions/_shared/session-files.ts";
import { registerForkTask } from "../extensions/fork-task/index.ts";
import { stubExtensionApi } from "../omomp-shared/host-stub.ts";
import { type LogRecord, recordingLogger } from "./extension-harness.ts";

type AnthropicWireBody = {
	readonly model: string;
	readonly system?: unknown;
	readonly tools?: unknown;
	readonly messages: unknown[];
	readonly thinking?: unknown;
	readonly output_config?: unknown;
	readonly compaction?: { readonly type?: string; readonly instructions?: string };
};

type AnthropicReply =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "tool_use"; readonly id: string; readonly name: string; readonly input: Record<string, unknown> }
	| { readonly kind: "compaction"; readonly content: string; readonly signature: string };

const PROVIDER = "anthropic-fork-test";
const MODEL_ID = "claude-opus-5-5";
const FORK_CALL = "toolu_fork_01";

function sseEvent(event: string, data: unknown): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function anthropicStreamOf(reply: AnthropicReply, seq: number): string {
	const chunks: string[] = [];
	chunks.push(
		sseEvent("message_start", {
			type: "message_start",
			message: {
				id: `msg_test_${seq}`,
				type: "message",
				role: "assistant",
				model: MODEL_ID,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: {
					input_tokens: 100,
					output_tokens: 1,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			},
		}),
	);
	if (reply.kind === "compaction") {
		chunks.push(
			sseEvent("content_block_start", {
				type: "content_block_start",
				index: 0,
				content_block: { type: "compaction", content: "" },
			}),
		);
		chunks.push(
			sseEvent("content_block_delta", {
				type: "content_block_delta",
				index: 0,
				delta: { type: "compaction_delta", content: reply.content, signature: reply.signature },
			}),
		);
		chunks.push(sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }));
		chunks.push(
			sseEvent("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "compaction", stop_sequence: null },
				usage: {
					input_tokens: 100,
					output_tokens: 20,
					iterations: [
						{
							type: "compaction",
							input_tokens: 50,
							output_tokens: 20,
							cache_read_input_tokens: 1000,
							cache_creation_input_tokens: 0,
						},
					],
				},
			}),
		);
	} else if (reply.kind === "tool_use") {
		chunks.push(
			sseEvent("content_block_start", {
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: reply.id, name: reply.name, input: {} },
			}),
		);
		chunks.push(
			sseEvent("content_block_delta", {
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: JSON.stringify(reply.input) },
			}),
		);
		chunks.push(sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }));
		chunks.push(
			sseEvent("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "tool_use", stop_sequence: null },
				usage: { output_tokens: 20 },
			}),
		);
	} else {
		chunks.push(
			sseEvent("content_block_start", {
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			}),
		);
		chunks.push(
			sseEvent("content_block_delta", {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: reply.text },
			}),
		);
		chunks.push(sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }));
		chunks.push(
			sseEvent("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 10 },
			}),
		);
	}
	chunks.push(sseEvent("message_stop", { type: "message_stop" }));
	return chunks.join("");
}

function stripBillingHeader(system: unknown): unknown {
	if (!Array.isArray(system)) return system;
	return system.filter((block) => {
		if (block === null || typeof block !== "object") return true;
		const text = "text" in block ? block.text : undefined;
		return typeof text !== "string" || !text.startsWith("x-anthropic-billing-header:");
	});
}

function normalizeWireMessages(value: unknown): unknown {
	if (Array.isArray(value)) {
		const stripped = value.map(normalizeWireMessages);
		return stripped;
	}
	if (value === null || typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (key === "cache_control") continue;
		out[key] = normalizeWireMessages(entry);
	}
	if (
		typeof out.role === "string" &&
		Array.isArray(out.content) &&
		out.content.length === 1 &&
		out.content[0] !== null &&
		typeof out.content[0] === "object"
	) {
		const only = out.content[0] as Record<string, unknown>;
		const keys = Object.keys(only);
		if (keys.length === 2 && only.type === "text" && typeof only.text === "string") {
			out.content = only.text;
		}
	}
	return out;
}

const ask: DispatchAsk = () => async () => ({ kind: "text", text: "split: false\nreport-limit: false" });
const taskParams = z.object({ tasks: z.array(z.object({ name: z.string(), agent: z.string() }).passthrough()) }).passthrough();

type AnthropicHost = {
	readonly requests: AnthropicWireBody[];
	parent(extensions?: readonly ExtensionFactory[], settingsOverrides?: Record<string, unknown>): Promise<AgentSession>;
	child(
		name: string,
		options?: {
			readonly extensions?: readonly ExtensionFactory[];
			readonly tools?: readonly AgentTool[];
			readonly settingsOverrides?: Record<string, unknown>;
		},
	): Promise<AgentSession>;
	close(): Promise<void>;
};

async function createAnthropicForkHost(script: (body: AnthropicWireBody) => AnthropicReply): Promise<AnthropicHost> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "osm-anthropic-compact-"));
	const cwd = path.join(dir, "caller-cwd");
	await fs.mkdir(cwd, { recursive: true });
	const requests: AnthropicWireBody[] = [];
	let seq = 0;
	const server = Bun.serve({
		port: 0,
		fetch: async (incoming) => {
			const body = (await incoming.json()) as AnthropicWireBody;
			requests.push(body);
			seq += 1;
			return new Response(anthropicStreamOf(script(body), seq), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const db = new Database(":memory:");
	const modelRegistry = new ModelRegistry(new AuthStorage(new SqliteAuthCredentialStore(db)));
	modelRegistry.registerProvider(PROVIDER, {
		baseUrl: `http://127.0.0.1:${server.port}`,
		apiKey: "sk-ant-test-key",
		api: "anthropic-messages",
		models: [
			{
				id: MODEL_ID,
				name: "Anthropic fork test model",
				reasoning: true,
				input: ["text"],
				cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
				contextWindow: 200000,
				maxTokens: 16384,
				thinking: {
					mode: "anthropic-adaptive",
					efforts: THINKING_EFFORTS.filter((effort) => effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh"),
					supportsDisplay: true,
				},
				compat: {
					supportsServerCompaction: true,
					supportsMidConversationToolChanges: true,
					supportsPerMessageEffort: true,
					supportsOutputEffort: true,
					supportsLongCacheRetention: true,
					supportsMidConversationSystem: true,
				},
				remoteCompaction: { api: "anthropic-messages", enabled: true },
			},
		],
	});
	const model = modelRegistry.find(PROVIDER, MODEL_ID);
	if (!model) throw new Error(`${PROVIDER}/${MODEL_ID} not registered`);

	const logs: LogRecord[] = [];
	const sessions = new Set<AgentSession>();
	let parentFile: string | undefined;
	let parentRunner: ExtensionRunner | undefined;

	const forkTask: ExtensionFactory = (api) =>
		registerForkTask(
			stubExtensionApi({
				on: api.on,
				registerTool: api.registerTool,
				getAllTools: api.getAllTools,
				appendEntry: api.appendEntry,
				events: api.events,
				logger: recordingLogger(logs),
			}),
			ask,
		);

	const taskTool: AgentTool = {
		name: "task",
		label: "Task",
		description: "Parent-only delegation tool",
		parameters: { type: "object", properties: {} },
		execute: async (toolCallId, params, signal) => {
			if (!parentRunner) throw new Error("parent not hosted");
			const progress: Array<{ index: number; id: string }> = [];
			for (const [index, item] of taskParams.parse(params).tasks.entries()) {
				const outcome = await parentRunner.emitBeforeSubagentSpawn(
					{
						type: "before_subagent_spawn",
						agent: item.agent,
						invocationKind: "task",
						patterns: [],
						spawnKey: item.name,
						parentToolCallId: toolCallId,
						itemIndex: index,
					},
					signal,
				);
				if (outcome && "block" in outcome && outcome.block) throw new Error(outcome.reason);
				progress.push({ index, id: item.name });
			}
			return { content: [{ type: "text", text: "dispatched" }], details: { progress } };
		},
	};

	const parentExtraTool: AgentTool = {
		name: "subagent_swarm",
		label: "Swarm",
		description: "Parent-only swarm orchestrator tool with substantial schema text for cache testing",
		parameters: {
			type: "object",
			properties: {
				goal: { type: "string", description: "Objective for the swarm" },
			},
		},
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};

	const standbyGoalTool: AgentTool = {
		name: "goal",
		label: "Goal",
		description: "Deferred standby goal tool",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};

	const hostSession = async (
		identity: ExtensionAgentIdentity,
		sessionManager: SessionManager,
		extensions: readonly ExtensionFactory[],
		tools: readonly AgentTool[],
		standbyTools: readonly AgentTool[],
		settingsOverrides: Record<string, unknown>,
	): Promise<{ readonly session: AgentSession; readonly runner: ExtensionRunner; readonly file: string }> => {
		const settings = Settings.isolated({
			"task.maxRecursionDepth": 2,
			"compaction.methodOrder": ["remote"],
			"compaction.keepRecentTokens": 1,
			"compaction.reserveTokens": 4096,
			...settingsOverrides,
		});
		const runtime = new ExtensionRuntime();
		const events = new EventBus();
		const loaded = [];
		for (const factory of [forkTask, ...extensions]) loaded.push(await loadExtensionFromFactory(factory, cwd, events, runtime));
		const runner = new ExtensionRunner(
			loaded,
			runtime,
			cwd,
			sessionManager,
			modelRegistry,
			undefined,
			settings,
			undefined,
			undefined,
			identity,
		);
		const registry = new Map<string, AgentTool>(tools.map((tool) => [tool.name, tool]));
		for (const registered of runner.getAllRegisteredTools()) {
			registry.set(registered.definition.name, wrapRegisteredTool(registered, runner));
		}
		const transformContext = (messages: Parameters<typeof runner.emitContext>[0], signal?: AbortSignal) =>
			runner.emitContext(messages, signal);
		const sideStreamFn = createSettingsAwareStreamFn(settings);
		const agent: Agent = new Agent({
			convertToLlm,
			getApiKey: (requestModel) => modelRegistry.resolver(requestModel, agent.sessionId),
			transformContext,
			onPayload: (payload, payloadModel, signal) => runner.emitBeforeProviderRequest(payload, payloadModel, signal),
			onResponse: (response, responseModel, signal) => runner.emitAfterProviderResponse(response, responseModel, signal),
			streamFn: sideStreamFn,
		});
		agent.replaceMessages(sessionManager.buildSessionContext({ model }).messages);
		const session = new AgentSession({
			agent,
			settings,
			sessionManager,
			modelRegistry,
			asyncJobManager: new AsyncJobManager({}),
			extensionRunner: runner,
			toolRegistry: registry,
			transformContext,
			sideStreamFn,
		});
		sessions.add(session);
		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
		});
		await session.setModel(model);
		const highEffort = THINKING_EFFORTS.find((effort) => effort === "high");
		if (!highEffort) throw new Error("missing high thinking effort");
		session.setThinkingLevel(highEffort);
		await session.setActiveToolsByName([...registry.keys()]);
		agent.setStandbyTools([...standbyTools]);
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("missing session file");
		AgentRegistry.global().register({
			id: identity.id,
			displayName: identity.id,
			kind: identity.kind,
			status: "running",
			session,
			sessionFile: file,
		});
		return { session, runner, file };
	};

	return {
		requests,
		parent: async (extensions = [], settingsOverrides = {}) => {
			const hosted = await hostSession(
				{ kind: "main", id: "Main", name: "main", depth: 0 },
				SessionManager.create(cwd, path.join(dir, "sessions")),
				extensions,
				[taskTool, parentExtraTool],
				[standbyGoalTool],
				settingsOverrides,
			);
			parentFile = hosted.file;
			parentRunner = hosted.runner;
			return hosted.session;
		},
		child: async (name, options = {}) => {
			if (!parentFile) throw new Error("parent not hosted");
			const file = path.join(sessionArtifactsDir(parentFile), `${name}.jsonl`);
			const hosted = await hostSession(
				{ kind: "sub", id: name, name: FORK_AGENT, depth: 1 },
				await SessionManager.open(file, path.dirname(file)),
				options.extensions ?? [],
				options.tools ?? [],
				[],
				options.settingsOverrides ?? {},
			);
			return hosted.session;
		},
		close: async () => {
			for (const session of [...sessions].reverse()) await session.dispose();
			sessions.clear();
			AgentRegistry.resetGlobalForTests();
			server.stop(true);
			db.close();
			await fs.rm(dir, { recursive: true, force: true });
		},
	};
}

const hosts: AnthropicHost[] = [];

afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
});

const childYieldTool: AgentTool = {
	name: "yield",
	label: "Yield",
	description: "Child-only yield tool",
	parameters: { type: "object", properties: { report: { type: "string" } } },
	execute: async () => ({ content: [{ type: "text", text: "yielded" }], details: {} }),
};

const childTodoTool: AgentTool = {
	name: "todo",
	label: "Todo",
	description: "Child dynamic todo tool that toggles between turns",
	parameters: { type: "object", properties: { ops: { type: "array" } } },
	execute: async () => ({ content: [{ type: "text", text: "todo ok" }], details: {} }),
};

describe("fork_task Anthropic native compaction cache alignment", () => {
	test("1st and 2nd compaction:remote requests match the preceding live turn's tools, system, cache_control, thinking, and message prefix byte for byte", async () => {
		let compactionCount = 0;
		const host = await createAnthropicForkHost((body) => {
			if (body.compaction?.type === "summarize") {
				compactionCount += 1;
				return {
					kind: "compaction",
					content: `Compacted summary #${compactionCount}`,
					signature: `sig_compact_${compactionCount}`,
				};
			}
			const lastText = JSON.stringify(body.messages.at(-1) ?? "");
			if (lastText.includes("FORK-NOW")) {
				return {
					kind: "tool_use",
					id: FORK_CALL,
					name: "fork_task",
					input: {
						context: "compact alignment",
						tasks: [{ name: "Alpha", task: "do work", workspace: "shared" }],
					},
				};
			}
			return { kind: "text", text: `reply:${host.requests.length}` };
		});
		hosts.push(host);

		const parentShaping: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: ["PARENT-STATIC-SYSTEM-PROMPT"] }));
			pi.on("context", (event) => ({
				messages: [{ role: "developer", content: [{ type: "text", text: "PARENT-PREPENDED-CONTEXT" }], timestamp: 1 }, ...event.messages],
			}));
		};
		const childContextInject: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: ["CHILD-UNREPLICATED-SYSTEM-PROMPT"] }));
			pi.on("context", (event) => ({
				messages: [
					{ role: "developer", content: [{ type: "text", text: "CHILD-EXTRA-INJECT-1" }], timestamp: 2 },
					{ role: "developer", content: [{ type: "text", text: "CHILD-EXTRA-INJECT-2" }], timestamp: 3 },
					...event.messages,
				],
			}));
		};

		const parent = await host.parent([parentShaping], { "providers.cacheRetention": "long" });
		await parent.prompt("TURN-ONE");
		await parent.prompt("FORK-NOW");

		const child = await host.child("Alpha", {
			extensions: [childContextInject],
			tools: [childYieldTool, childTodoTool],
			settingsOverrides: { "providers.cacheRetention": "short" },
		});
		await child.prompt("CHILD-TURN-1");
		await child.prompt("CHILD-TURN-2");
		await child.prompt("CHILD-TURN-3");

		const liveBeforeFirstCompact = host.requests.at(-1)!;
		expect(liveBeforeFirstCompact.compaction).toBeUndefined();

		const firstCompactCount = host.requests.length;
		await child.compact();
		const firstCompactReq = host.requests[firstCompactCount]!;
		expect(firstCompactReq.compaction?.type).toBe("summarize");
		expect(stripBillingHeader(firstCompactReq.system)).toEqual(stripBillingHeader(liveBeforeFirstCompact.system));
		expect(JSON.stringify(firstCompactReq.system)).toContain('"ttl":"1h"');
		expect(firstCompactReq.tools).toEqual(liveBeforeFirstCompact.tools);
		expect(JSON.stringify(firstCompactReq.tools)).toContain('"_goal"');
		expect(firstCompactReq.thinking).toEqual(liveBeforeFirstCompact.thinking);
		expect(firstCompactReq.output_config).toEqual(liveBeforeFirstCompact.output_config);
		const firstShared = Math.min(firstCompactReq.messages.length, liveBeforeFirstCompact.messages.length);
		expect(firstShared).toBeGreaterThan(0);
		expect(normalizeWireMessages(firstCompactReq.messages.slice(0, firstShared))).toEqual(
			normalizeWireMessages(liveBeforeFirstCompact.messages.slice(0, firstShared)),
		);
		expect(JSON.stringify(firstCompactReq.messages[0])).toContain("PARENT-PREPENDED-CONTEXT");
		expect(JSON.stringify(firstCompactReq.messages)).not.toContain("CHILD-EXTRA-INJECT");

		await child.setActiveToolsByName(["yield"]);
		await child.prompt("CHILD-AFTER-COMPACT-1");
		await child.prompt("CHILD-AFTER-COMPACT-2");
		await child.prompt("CHILD-AFTER-COMPACT-3");

		const liveBeforeSecondCompact = host.requests.at(-1)!;
		expect(liveBeforeSecondCompact.compaction).toBeUndefined();

		const secondCompactCount = host.requests.length;
		await child.compact();
		const secondCompactReq = host.requests[secondCompactCount]!;
		expect(secondCompactReq.compaction?.type).toBe("summarize");
		expect(stripBillingHeader(secondCompactReq.system)).toEqual(stripBillingHeader(liveBeforeSecondCompact.system));
		expect(secondCompactReq.tools).toEqual(liveBeforeSecondCompact.tools);
		expect(secondCompactReq.thinking).toEqual(liveBeforeSecondCompact.thinking);
		expect(secondCompactReq.output_config).toEqual(liveBeforeSecondCompact.output_config);
		const secondShared = Math.min(secondCompactReq.messages.length, liveBeforeSecondCompact.messages.length);
		expect(secondShared).toBeGreaterThan(0);
		expect(normalizeWireMessages(secondCompactReq.messages.slice(0, secondShared))).toEqual(
			normalizeWireMessages(liveBeforeSecondCompact.messages.slice(0, secondShared)),
		);
	});

	test("1st compaction:remote aligns even when the cut falls inside the inherited parent history before forkNotice", async () => {
		const host = await createAnthropicForkHost((body) => {
			if (body.compaction?.type === "summarize") {
				return { kind: "compaction", content: "Early cut summary", signature: "sig_early_1" };
			}
			const lastText = JSON.stringify(body.messages.at(-1) ?? "");
			if (lastText.includes("FORK-NOW")) {
				return {
					kind: "tool_use",
					id: FORK_CALL,
					name: "fork_task",
					input: {
						context: "early cut",
						tasks: [{ name: "Early", task: "tiny task", workspace: "shared" }],
					},
				};
			}
			return { kind: "text", text: `reply:${host.requests.length}:${"x".repeat(400)}` };
		});
		hosts.push(host);

		const parentShaping: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: ["PARENT-EARLY-SYSTEM"] }));
			pi.on("context", (event) => ({
				messages: [{ role: "developer", content: [{ type: "text", text: "PARENT-EARLY-PREPENDED" }], timestamp: 1 }, ...event.messages],
			}));
		};

		const parent = await host.parent([parentShaping]);
		await parent.prompt(`TURN-1 ${"a".repeat(2000)}`);
		await parent.prompt(`TURN-2 ${"b".repeat(2000)}`);
		await parent.prompt(`TURN-3 ${"c".repeat(2000)}`);
		await parent.prompt("FORK-NOW");

		const child = await host.child("Early", {
			tools: [childYieldTool],
			settingsOverrides: { "compaction.keepRecentTokens": 1200 },
		});
		await child.prompt("TINY-CHILD-TURN");

		const liveBeforeCompact = host.requests.at(-1)!;
		const beforeCount = host.requests.length;
		await child.compact();
		const compactReq = host.requests[beforeCount]!;
		expect(compactReq.compaction?.type).toBe("summarize");
		expect(stripBillingHeader(compactReq.system)).toEqual(stripBillingHeader(liveBeforeCompact.system));
		expect(compactReq.tools).toEqual(liveBeforeCompact.tools);
		expect(compactReq.messages.length).toBeGreaterThan(0);
		expect(compactReq.messages.length).toBeLessThan(liveBeforeCompact.messages.length);
		expect(normalizeWireMessages(compactReq.messages)).toEqual(
			normalizeWireMessages(liveBeforeCompact.messages.slice(0, compactReq.messages.length)),
		);
		expect(JSON.stringify(compactReq.messages[0])).toContain("PARENT-EARLY-PREPENDED");
	});
});

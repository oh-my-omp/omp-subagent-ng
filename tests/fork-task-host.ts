import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool, type ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type Context, type Model, type ServiceTier, serviceTierFamily } from "@oh-my-pi/pi-ai";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import {
	AgentSession,
	convertToLlm,
	type ExtensionAgentIdentity,
	type ExtensionError,
	type ExtensionFactory,
	ModelRegistry,
	SessionManager,
	Settings,
	z,
	type zod,
} from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { wrapRegisteredTool } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { createSessionDateCwdReminderJournal, DateCwdReminderInjector } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { DispatchAsk } from "../extensions/_shared/dispatch-gates.ts";
import { FORK_AGENT } from "../extensions/_shared/orchestrator.ts";
import { sessionArtifactsDir } from "../extensions/_shared/session-files.ts";
import { registerForkTask } from "../extensions/fork-task/index.ts";
import { stubExtensionApi } from "../omomp-shared/host-stub.ts";
import { allowlist, type LogRecord, recordingLogger } from "./extension-harness.ts";

export type ForkHostApi = "openai-completions" | "anthropic-messages" | "openai-responses";

export type Reply =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "call"; readonly id: string; readonly name: string; readonly input: unknown }
	| { readonly kind: "compaction"; readonly content: string; readonly signature: string }
	| { readonly kind: "responses_compaction"; readonly encryptedContent: string };

export const wireRequestSchema = z
	.object({ model: z.string(), messages: z.array(z.unknown()), tools: z.array(z.unknown()).optional() })
	.passthrough();

export type WireRequest = zod.infer<typeof wireRequestSchema>;

const anthropicWireBodySchema = z
	.object({
		model: z.string(),
		messages: z.array(z.unknown()),
		tools: z.array(z.unknown()).optional(),
		system: z.unknown().optional(),
		thinking: z.unknown().optional(),
		output_config: z.unknown().optional(),
		service_tier: z.string().optional(),
		compaction: z.object({ type: z.string().optional(), instructions: z.string().optional() }).passthrough().optional(),
	})
	.passthrough();

export type AnthropicWireBody = zod.infer<typeof anthropicWireBodySchema>;

const responsesWireBodySchema = z
	.object({
		model: z.string(),
		instructions: z.string().optional(),
		input: z.union([z.string(), z.array(z.unknown())]).optional(),
		tools: z.array(z.unknown()).optional(),
		reasoning: z.unknown().optional(),
		service_tier: z.string().optional(),
		prompt_cache_key: z.string().optional(),
	})
	.passthrough();

export type ResponsesWireBody = zod.infer<typeof responsesWireBodySchema>;

export type CapturedRequest =
	| {
			readonly api: "anthropic-messages";
			readonly path: string;
			readonly headers: Readonly<Record<string, string>>;
			readonly body: AnthropicWireBody;
	  }
	| {
			readonly api: "openai-completions";
			readonly path: string;
			readonly headers: Readonly<Record<string, string>>;
			readonly body: WireRequest;
	  }
	| {
			readonly api: "openai-responses";
			readonly path: string;
			readonly headers: Readonly<Record<string, string>>;
			readonly body: ResponsesWireBody;
	  };

export type Provider = {
	readonly baseUrl: string;
	readonly requests: readonly WireRequest[];
	readonly captured: readonly CapturedRequest[];
	stop(): void;
};

export type ForkHostOptions = {
	readonly api?: ForkHostApi;
	readonly defaultSettings?: Readonly<Record<string, unknown>>;
};

export type DateCwdClock = {
	readonly getDate: () => string;
	readonly getCwd: () => string;
};

export type HostSessionOptions = {
	readonly extensions?: readonly ExtensionFactory[];
	readonly tools?: readonly AgentTool[];
	readonly standbyTools?: readonly AgentTool[];
	readonly settingsOverrides?: Readonly<Record<string, unknown>>;
	readonly thinkingLevel?: ThinkingLevel;
	readonly serviceTier?: ServiceTier;
	readonly cwd?: string;
	readonly dateCwdReminder?: DateCwdClock;
};

const PROVIDER = "fork-trace";
const MODEL_ID = "claude-haiku-5-5";

function sseEvent(event: string | undefined, data: unknown): string {
	return `${event === undefined ? "" : `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`;
}

function chatStreamOf(reply: Reply): string {
	if (reply.kind === "compaction" || reply.kind === "responses_compaction") {
		throw new Error(`reply kind ${reply.kind} is not valid for openai-completions`);
	}
	const delta =
		reply.kind === "text"
			? { role: "assistant", content: reply.text }
			: {
					role: "assistant",
					tool_calls: [
						{ index: 0, id: reply.id, type: "function", function: { name: reply.name, arguments: JSON.stringify(reply.input) } },
					],
				};
	const chunk = (choice: object, usage?: object) => ({
		id: "chatcmpl-trace",
		object: "chat.completion.chunk",
		created: 0,
		model: MODEL_ID,
		choices: [choice],
		...(usage ? { usage } : {}),
	});
	const chunks = [
		chunk({ index: 0, delta, finish_reason: null }),
		chunk(
			{ index: 0, delta: {}, finish_reason: reply.kind === "text" ? "stop" : "tool_calls" },
			{ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
		),
	];
	return `${chunks.map((entry) => sseEvent(undefined, entry)).join("")}data: [DONE]\n\n`;
}

function anthropicStreamOf(reply: Reply, seq: number): string {
	if (reply.kind === "responses_compaction") {
		throw new Error("responses_compaction reply is not valid for anthropic-messages");
	}
	const chunks: string[] = [
		sseEvent("message_start", {
			type: "message_start",
			message: {
				id: `msg_trace_${seq}`,
				type: "message",
				role: "assistant",
				model: MODEL_ID,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		}),
	];
	switch (reply.kind) {
		case "compaction":
			chunks.push(
				sseEvent("content_block_start", {
					type: "content_block_start",
					index: 0,
					content_block: { type: "compaction", content: reply.content, signature: reply.signature },
				}),
				sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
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
			break;
		case "call":
			chunks.push(
				sseEvent("content_block_start", {
					type: "content_block_start",
					index: 0,
					content_block: { type: "tool_use", id: reply.id, name: reply.name, input: {} },
				}),
				sseEvent("content_block_delta", {
					type: "content_block_delta",
					index: 0,
					delta: { type: "input_json_delta", partial_json: JSON.stringify(reply.input) },
				}),
				sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
				sseEvent("message_delta", {
					type: "message_delta",
					delta: { stop_reason: "tool_use", stop_sequence: null },
					usage: { output_tokens: 20 },
				}),
			);
			break;
		case "text":
			chunks.push(
				sseEvent("content_block_start", {
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				}),
				sseEvent("content_block_delta", {
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: reply.text },
				}),
				sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
				sseEvent("message_delta", {
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 10 },
				}),
			);
			break;
	}
	chunks.push(sseEvent("message_stop", { type: "message_stop" }));
	return chunks.join("");
}

function responsesStreamOf(reply: Reply, seq: number): Response {
	if (reply.kind === "compaction") {
		throw new Error("compaction reply is not valid for openai-responses");
	}
	if (reply.kind === "responses_compaction") {
		return new Response(
			JSON.stringify({
				id: `cmp_resp_${seq}`,
				object: "response.compaction",
				output: [{ id: `cmp_${seq}`, type: "compaction", encrypted_content: reply.encryptedContent }],
				usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
			}),
			{ headers: { "content-type": "application/json" } },
		);
	}
	const responseId = `resp_trace_${seq}`;
	let sequence = 0;
	const frames: string[] = [];
	const emit = (type: string, data: Record<string, unknown>): void => {
		frames.push(sseEvent(type, { type, sequence_number: sequence++, ...data }));
	};
	const envelope = (status: string, output: readonly unknown[], usage?: Record<string, unknown>) => ({
		id: responseId,
		object: "response",
		created_at: 0,
		status,
		model: MODEL_ID,
		output,
		...(usage === undefined ? {} : { usage }),
	});
	emit("response.created", { response: envelope("in_progress", []) });
	const items: Record<string, unknown>[] = [];
	if (reply.kind === "text") {
		const id = `msg_trace_${seq}`;
		emit("response.output_item.added", {
			output_index: 0,
			item: { id, type: "message", role: "assistant", status: "in_progress", content: [] },
		});
		const part = { type: "output_text", text: "", annotations: [] };
		emit("response.content_part.added", { item_id: id, output_index: 0, content_index: 0, part });
		emit("response.output_text.delta", { item_id: id, output_index: 0, content_index: 0, delta: reply.text });
		emit("response.output_text.done", { item_id: id, output_index: 0, content_index: 0, text: reply.text });
		emit("response.content_part.done", { item_id: id, output_index: 0, content_index: 0, part: { ...part, text: reply.text } });
		const done = {
			id,
			type: "message",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: reply.text, annotations: [] }],
		};
		emit("response.output_item.done", { output_index: 0, item: done });
		items.push(done);
	} else {
		const id = `fc_trace_${seq}`;
		const serialized = JSON.stringify(reply.input);
		const base = { id, type: "function_call", call_id: reply.id, name: reply.name };
		emit("response.output_item.added", { output_index: 0, item: { ...base, arguments: "", status: "in_progress" } });
		emit("response.function_call_arguments.delta", { item_id: id, output_index: 0, delta: serialized });
		emit("response.function_call_arguments.done", { item_id: id, output_index: 0, arguments: serialized });
		const done = { ...base, arguments: serialized, status: "completed" };
		emit("response.output_item.done", { output_index: 0, item: done });
		items.push(done);
	}
	emit("response.completed", {
		response: envelope("completed", items, {
			input_tokens: 100,
			input_tokens_details: { cached_tokens: 0 },
			output_tokens: 20,
			output_tokens_details: { reasoning_tokens: 0 },
			total_tokens: 120,
		}),
	});
	return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
}

function normalizedHeaders(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {};
	headers.forEach((value, key) => {
		result[key.toLowerCase()] = value;
	});
	return result;
}

function responsesAsWireRequest(body: ResponsesWireBody): WireRequest {
	const messages =
		typeof body.input === "string" ? [{ role: "user", content: body.input }] : Array.isArray(body.input) ? [...body.input] : [];
	return { ...body, model: body.model, messages };
}

export function startProvider(
	script: (request: WireRequest, captured: CapturedRequest) => Reply,
	api: ForkHostApi = "openai-completions",
): Provider {
	const requests: WireRequest[] = [];
	const captured: CapturedRequest[] = [];
	let seq = 0;
	const server = Bun.serve({
		port: 0,
		fetch: async (incoming) => {
			seq += 1;
			const url = new URL(incoming.url);
			const headers = normalizedHeaders(incoming.headers);
			const raw: unknown = await incoming.json();
			switch (api) {
				case "openai-completions": {
					const body = wireRequestSchema.parse(raw);
					const entry: CapturedRequest = { api, path: url.pathname, headers, body };
					requests.push(body);
					captured.push(entry);
					return new Response(chatStreamOf(script(body, entry)), { headers: { "content-type": "text/event-stream" } });
				}
				case "anthropic-messages": {
					const body = anthropicWireBodySchema.parse(raw);
					const entry: CapturedRequest = { api, path: url.pathname, headers, body };
					requests.push(body);
					captured.push(entry);
					return new Response(anthropicStreamOf(script(body, entry), seq), { headers: { "content-type": "text/event-stream" } });
				}
				case "openai-responses": {
					const body = responsesWireBodySchema.parse(raw);
					const entry: CapturedRequest = { api, path: url.pathname, headers, body };
					const view = responsesAsWireRequest(body);
					requests.push(view);
					captured.push(entry);
					return responsesStreamOf(script(view, entry), seq);
				}
			}
		},
	});
	return { baseUrl: `http://127.0.0.1:${server.port}`, requests, captured, stop: () => server.stop(true) };
}

export function lastMessageMentions(request: WireRequest, cue: string): boolean {
	return JSON.stringify(request.messages.at(-1) ?? null).includes(cue);
}

export function lastMessageIsToolResult(request: WireRequest): boolean {
	const raw = JSON.stringify(request.messages.at(-1) ?? null);
	return raw.startsWith('{"role":"tool"') || raw.includes('"type":"tool_result"') || raw.includes('"type":"function_call_output"');
}

export type HostedSession = {
	readonly session: AgentSession;
	readonly runner: ExtensionRunner;
	readonly sessionManager: SessionManager;
	readonly file: string;
};

export type ToolOutcome = { readonly isError: boolean; readonly text: string };

export type ForkHost = {
	readonly dir: string;
	readonly cwd: string;
	readonly provider: Provider;
	readonly logs: LogRecord[];
	readonly errors: ExtensionError[];
	readonly spawned: string[];
	readonly dispatched: Readonly<Record<string, unknown>>[];
	host(
		identity: ExtensionAgentIdentity,
		sessionManager: SessionManager,
		extensions?: readonly ExtensionFactory[],
		tools?: readonly AgentTool[],
		options?: Omit<HostSessionOptions, "extensions" | "tools">,
	): Promise<HostedSession>;
	parent(extensionsOrOptions?: readonly ExtensionFactory[] | HostSessionOptions): Promise<HostedSession>;
	child(name: string, extensionsOrOptions?: readonly ExtensionFactory[] | HostSessionOptions): Promise<HostedSession>;
	park(hosted: HostedSession, id: string): Promise<void>;
	artifactsDir(): string;
	close(): Promise<void>;
};

const SETTINGS = { "task.maxRecursionDepth": 2, ...allowlist(`${PROVIDER}/${MODEL_ID}`) } as const;

const ask: DispatchAsk = () => async () => ({ kind: "text", text: "split: false\nreport-limit: false" });

const taskParams = z.object({ tasks: z.array(z.object({ name: z.string(), agent: z.string() }).passthrough()) }).passthrough();

function isExtensionList(input: readonly ExtensionFactory[] | HostSessionOptions): input is readonly ExtensionFactory[] {
	return Array.isArray(input);
}

function normalizeSessionOptions(input?: readonly ExtensionFactory[] | HostSessionOptions): HostSessionOptions {
	if (input === undefined) return {};
	return isExtensionList(input) ? { extensions: input } : input;
}

function registerHostModel(modelRegistry: ModelRegistry, baseUrl: string, api: ForkHostApi): Model {
	switch (api) {
		case "openai-completions":
			modelRegistry.registerProvider(PROVIDER, {
				baseUrl,
				apiKey: "fork-trace-key",
				api: "openai-completions",
				models: [
					{
						id: MODEL_ID,
						name: "Fork trace model",
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200000,
						maxTokens: 4096,
					},
				],
			});
			break;
		case "anthropic-messages":
			modelRegistry.registerProvider(PROVIDER, {
				baseUrl,
				apiKey: "sk-ant-fork-trace",
				api: "anthropic-messages",
				models: [
					{
						id: MODEL_ID,
						name: "Anthropic fork trace model",
						reasoning: true,
						input: ["text"],
						cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
						contextWindow: 200000,
						maxTokens: 16384,
						thinking: {
							mode: "anthropic-adaptive",
							efforts: THINKING_EFFORTS.filter(
								(effort) => effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh",
							),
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
			break;
		case "openai-responses":
			modelRegistry.registerProvider(PROVIDER, {
				baseUrl: `${baseUrl}/v1`,
				apiKey: "sk-openai-fork-trace",
				api: "openai-responses",
				models: [
					{
						id: MODEL_ID,
						name: "Responses fork trace model",
						reasoning: true,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200000,
						maxTokens: 16384,
						thinking: {
							mode: "effort",
							efforts: THINKING_EFFORTS.filter((effort) => effort === "low" || effort === "medium" || effort === "high"),
						},
						remoteCompaction: { api: "openai-responses", enabled: true },
					},
				],
			});
			break;
	}
	const model = modelRegistry.find(PROVIDER, MODEL_ID);
	if (!model) throw new Error(`${PROVIDER}/${MODEL_ID} was not registered`);
	return model;
}

export async function forkHost(
	script: (request: WireRequest, captured: CapturedRequest) => Reply,
	hostOptions: ForkHostOptions = {},
): Promise<ForkHost> {
	const api = hostOptions.api ?? "openai-completions";
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "osm-fork-host-"));
	const cwd = path.join(dir, "caller-cwd");
	await fs.mkdir(cwd, { recursive: true });
	const provider = startProvider(script, api);
	const db = new Database(":memory:");
	const modelRegistry = new ModelRegistry(new AuthStorage(new SqliteAuthCredentialStore(db)));
	const model = registerHostModel(modelRegistry, provider.baseUrl, api);
	const logs: LogRecord[] = [];
	const errors: ExtensionError[] = [];
	const spawned: string[] = [];
	const dispatched: Readonly<Record<string, unknown>>[] = [];
	const sessions = new Set<AgentSession>();
	let parentFile: string | undefined;
	let parentRunner: ExtensionRunner | undefined;

	const forkTask: ExtensionFactory = (apiFactory) =>
		registerForkTask(
			stubExtensionApi({
				on: apiFactory.on,
				registerTool: apiFactory.registerTool,
				getAllTools: apiFactory.getAllTools,
				appendEntry: apiFactory.appendEntry,
				events: apiFactory.events,
				logger: recordingLogger(logs),
			}),
			ask,
		);

	const taskTool: AgentTool = {
		name: "task",
		label: "Task",
		description: "Delegate tasks",
		parameters: { type: "object", properties: {} },
		execute: async (toolCallId, params, signal) => {
			if (!parentRunner) throw new Error("the parent session is not hosted");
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
				spawned.push(item.name);
				dispatched.push(item);
				progress.push({ index, id: item.name });
			}
			return { content: [{ type: "text", text: "dispatched" }], details: { progress } };
		},
	};

	const host: ForkHost["host"] = async (identity, sessionManager, extensions = [], tools = [], sessionOptions = {}) => {
		const sessionCwd = sessionOptions.cwd ?? cwd;
		await fs.mkdir(sessionCwd, { recursive: true });
		const settings = Settings.isolated({
			...SETTINGS,
			...(hostOptions.defaultSettings ?? {}),
			...(sessionOptions.settingsOverrides ?? {}),
		});
		const runtime = new ExtensionRuntime();
		const events = new EventBus();
		const loaded = [];
		for (const factory of [forkTask, ...extensions]) loaded.push(await loadExtensionFromFactory(factory, sessionCwd, events, runtime));
		const runner = new ExtensionRunner(
			loaded,
			runtime,
			sessionCwd,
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
		const reminderClock = sessionOptions.dateCwdReminder;
		const reminderInjector = reminderClock ? new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager)) : undefined;
		const transformProviderContext = reminderInjector
			? (context: Context): Context => reminderInjector.transform(context, reminderClock!.getDate(), reminderClock!.getCwd())
			: undefined;
		const sideStreamFn = createSettingsAwareStreamFn(settings);
		const agent: Agent = new Agent({
			convertToLlm,
			getApiKey: (requestModel) => modelRegistry.resolver(requestModel, agent.sessionId),
			transformContext,
			...(transformProviderContext ? { transformProviderContext } : {}),
			onPayload: (payload, payloadModel, signal) => runner.emitBeforeProviderRequest(payload, payloadModel, signal),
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
			onResponse: (response, responseModel, signal) => runner.emitAfterProviderResponse(response, responseModel, signal),
			toolRegistry: registry,
			transformContext,
			...(transformProviderContext ? { transformProviderContext } : {}),
			sideStreamFn,
		});
		sessions.add(session);
		await initializeExtensions(session, {
			reportSendError: (_action, error) => errors.push({ extensionPath: "send", event: "send", error: error.message }),
			reportRuntimeError: (error) => errors.push(error),
		});
		await session.setModel(model);
		if (sessionOptions.thinkingLevel !== undefined) {
			session.setThinkingLevel(sessionOptions.thinkingLevel, false);
		}
		if (sessionOptions.serviceTier !== undefined) {
			const family = serviceTierFamily(model);
			if (family !== undefined) session.setServiceTierFamily(family, sessionOptions.serviceTier);
		}
		await session.setActiveToolsByName([...registry.keys()]);
		if (sessionOptions.standbyTools && sessionOptions.standbyTools.length > 0) {
			agent.setStandbyTools([...sessionOptions.standbyTools]);
		}
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error(`${identity.id} has no session file`);
		AgentRegistry.global().register({
			id: identity.id,
			displayName: identity.id,
			kind: identity.kind,
			status: "running",
			session,
			sessionFile: file,
		});
		return { session, runner, sessionManager, file };
	};

	const artifactsDir = () => {
		if (!parentFile) throw new Error("the parent session is not hosted");
		return sessionArtifactsDir(parentFile);
	};

	return {
		dir,
		cwd,
		provider,
		logs,
		errors,
		spawned,
		dispatched,
		host,
		parent: async (extensionsOrOptions) => {
			const opts = normalizeSessionOptions(extensionsOrOptions);
			const parentCwd = opts.cwd ?? cwd;
			const hosted = await host(
				{ kind: "main", id: "Main", name: "main", depth: 0 },
				SessionManager.create(parentCwd, path.join(dir, "sessions")),
				opts.extensions ?? [],
				[taskTool, ...(opts.tools ?? [])],
				opts,
			);
			parentFile = hosted.file;
			parentRunner = hosted.runner;
			return hosted;
		},
		child: async (name, extensionsOrOptions) => {
			const opts = normalizeSessionOptions(extensionsOrOptions);
			const file = path.join(artifactsDir(), `${name}.jsonl`);
			return host(
				{ kind: "sub", id: name, name: FORK_AGENT, depth: 1 },
				await SessionManager.open(file, path.dirname(file)),
				opts.extensions ?? [],
				opts.tools ?? [],
				opts,
			);
		},
		park: async (hosted, id) => {
			sessions.delete(hosted.session);
			await hosted.session.dispose();
			AgentRegistry.global().register({ id, displayName: id, kind: "sub", status: "parked", session: null, sessionFile: hosted.file });
		},
		artifactsDir,
		close: async () => {
			for (const session of [...sessions].reverse()) await session.dispose();
			sessions.clear();
			AgentRegistry.resetGlobalForTests();
			provider.stop();
			db.close();
			await fs.rm(dir, { recursive: true, force: true });
		},
	};
}

export function toolOutcome(messages: readonly AgentMessage[], toolCallId: string): ToolOutcome {
	for (const message of messages) {
		if (message.role !== "toolResult" || message.toolCallId !== toolCallId) continue;
		const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		return { isError: message.isError === true, text };
	}
	throw new Error(`no result was recorded for tool call ${toolCallId}`);
}

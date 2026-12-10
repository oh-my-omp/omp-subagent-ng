import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import {
	AgentSession,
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
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { DispatchAsk } from "../extensions/_shared/dispatch-gates.ts";
import { FORK_AGENT } from "../extensions/_shared/orchestrator.ts";
import { sessionArtifactsDir } from "../extensions/_shared/session-files.ts";
import { registerForkTask } from "../extensions/fork-task/index.ts";
import { stubExtensionApi } from "../omomp-shared/host-stub.ts";
import { type LogRecord, recordingLogger } from "./extension-harness.ts";

export type Reply =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "call"; readonly id: string; readonly name: string; readonly input: unknown };

export const wireRequestSchema = z
	.object({ model: z.string(), messages: z.array(z.unknown()), tools: z.array(z.unknown()).optional() })
	.passthrough();

export type WireRequest = zod.infer<typeof wireRequestSchema>;

export type Provider = {
	readonly baseUrl: string;
	readonly requests: readonly WireRequest[];
	stop(): void;
};

const PROVIDER = "fork-trace";
const MODEL_ID = "fork-trace-model";

function streamOf(reply: Reply): string {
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
	return `${chunks.map((entry) => `data: ${JSON.stringify(entry)}\n\n`).join("")}data: [DONE]\n\n`;
}

export function startProvider(script: (request: WireRequest) => Reply): Provider {
	const requests: WireRequest[] = [];
	const server = Bun.serve({
		port: 0,
		fetch: async (incoming) => {
			const request = wireRequestSchema.parse(await incoming.json());
			requests.push(request);
			return new Response(streamOf(script(request)), { headers: { "content-type": "text/event-stream" } });
		},
	});
	return { baseUrl: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

export function lastMessageMentions(request: WireRequest, cue: string): boolean {
	return JSON.stringify(request.messages.at(-1) ?? null).includes(cue);
}

export function lastMessageIsToolResult(request: WireRequest): boolean {
	return JSON.stringify(request.messages.at(-1) ?? null).startsWith('{"role":"tool"');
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
	): Promise<HostedSession>;
	parent(extensions?: readonly ExtensionFactory[]): Promise<HostedSession>;
	child(name: string, extensions?: readonly ExtensionFactory[]): Promise<HostedSession>;
	park(hosted: HostedSession, id: string): Promise<void>;
	artifactsDir(): string;
	close(): Promise<void>;
};

const SETTINGS = { "task.maxRecursionDepth": 2 } as const;

const ask: DispatchAsk = () => async () => ({ kind: "text", text: "split: false\nreport-limit: false" });

const taskParams = z.object({ tasks: z.array(z.object({ name: z.string(), agent: z.string() }).passthrough()) }).passthrough();

export async function forkHost(script: (request: WireRequest) => Reply): Promise<ForkHost> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "osm-fork-host-"));
	const cwd = path.join(dir, "caller-cwd");
	await fs.mkdir(cwd, { recursive: true });
	const provider = startProvider(script);
	const db = new Database(":memory:");
	const modelRegistry = new ModelRegistry(new AuthStorage(new SqliteAuthCredentialStore(db)));
	modelRegistry.registerProvider(PROVIDER, {
		baseUrl: provider.baseUrl,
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
	const model = modelRegistry.find(PROVIDER, MODEL_ID);
	if (!model) throw new Error(`${PROVIDER}/${MODEL_ID} was not registered`);
	const logs: LogRecord[] = [];
	const errors: ExtensionError[] = [];
	const spawned: string[] = [];
	const dispatched: Readonly<Record<string, unknown>>[] = [];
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

	const host: ForkHost["host"] = async (identity, sessionManager, extensions = [], tools = []) => {
		const settings = Settings.isolated(SETTINGS);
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
		for (const registered of runner.getAllRegisteredTools())
			registry.set(registered.definition.name, wrapRegisteredTool(registered, runner));
		const agent: Agent = new Agent({
			getApiKey: (requestModel) => modelRegistry.resolver(requestModel, agent.sessionId),
			transformContext: (messages, signal) => runner.emitContext(messages, signal),
			onPayload: (payload, payloadModel, signal) => runner.emitBeforeProviderRequest(payload, payloadModel, signal),
			onResponse: (response, responseModel, signal) => runner.emitAfterProviderResponse(response, responseModel, signal),
		});
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const session = new AgentSession({
			agent,
			settings,
			sessionManager,
			modelRegistry,
			asyncJobManager: new AsyncJobManager({}),
			extensionRunner: runner,
			toolRegistry: registry,
		});
		sessions.add(session);
		await initializeExtensions(session, {
			reportSendError: (_action, error) => errors.push({ extensionPath: "send", event: "send", error: error.message }),
			reportRuntimeError: (error) => errors.push(error),
		});
		await session.setModel(model);
		await session.setActiveToolsByName([...registry.keys()]);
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
		parent: async (extensions = []) => {
			const hosted = await host(
				{ kind: "main", id: "Main", name: "main", depth: 0 },
				SessionManager.create(cwd, path.join(dir, "sessions")),
				extensions,
				[taskTool],
			);
			parentFile = hosted.file;
			parentRunner = hosted.runner;
			return hosted;
		},
		child: async (name, extensions = []) => {
			const file = path.join(artifactsDir(), `${name}.jsonl`);
			return host({ kind: "sub", id: name, name: FORK_AGENT, depth: 1 }, await SessionManager.open(file, path.dirname(file)), extensions);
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

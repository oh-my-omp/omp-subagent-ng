import { Database } from "bun:sqlite";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	AgentSession,
	type Extension,
	type ExtensionAgentIdentity,
	type ExtensionContext,
	type ExtensionEvent,
	type ExtensionFactory,
	ModelRegistry,
	SessionManager,
	Settings,
	type ToolCallEvent,
	type ToolCallEventResult,
	type ToolDefinition,
	z,
	type zod,
} from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";

export const MAIN_AGENT: ExtensionAgentIdentity = { kind: "main", id: "Main", name: "main", depth: 0 };

export const allowlist = (...models: readonly string[]) => ({ "task.perCallModel": "on", "task.perCallModelAllow": [...models] }) as const;

export function assistantToolCall(id: string, name: string, args: Record<string, unknown>, timestamp = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp,
	};
}

export function toolResult(toolCallId: string, toolName: string, text: string, timestamp = 0): ToolResultMessage {
	return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, timestamp };
}

export type LogRecord = {
	readonly level: "debug" | "info" | "warn" | "error";
	readonly message: string;
	readonly context: Parameters<typeof logger.info>[1];
};

export function recordingLogger(records: LogRecord[]): typeof logger {
	return {
		...logger,
		debug: (message, context) => {
			records.push({ level: "debug", message, context });
		},
		info: (message, context) => {
			records.push({ level: "info", message, context });
		},
		warn: (message, context) => {
			records.push({ level: "warn", message, context });
		},
		error: (message, context) => {
			records.push({ level: "error", message, context });
		},
	};
}

export function stubSessionHandle<Key extends keyof AgentSessionHandle>(members: Pick<AgentSessionHandle, Key>): AgentSessionHandle {
	const given: Partial<AgentSessionHandle> = members;
	const take = <Member extends keyof AgentSessionHandle>(key: Member & string): AgentSessionHandle[Member] => {
		const value = given[key];
		if (value === undefined) throw new Error(`AgentSessionHandle.${key} is not stubbed`);
		return value;
	};
	return {
		get instanceKey() {
			return take("instanceKey");
		},
		get inheritableContext() {
			return take("inheritableContext");
		},
		get agent() {
			return take("agent");
		},
		get sessionManager() {
			return take("sessionManager");
		},
		get isStreaming() {
			return take("isStreaming");
		},
		get runStartedAt() {
			return given.runStartedAt;
		},
		get ircWakesPending() {
			return take("ircWakesPending");
		},
		get hasPendingWake() {
			return take("hasPendingWake");
		},
		get messages() {
			return take("messages");
		},
		get sessionFile() {
			return given.sessionFile;
		},
		get model() {
			return given.model;
		},
		get thinkingLevel() {
			return given.thinkingLevel;
		},
		get servingModel() {
			return given.servingModel;
		},
		get effectiveExtensionRoots() {
			return take("effectiveExtensionRoots");
		},
		get hindsightActive() {
			return take("hindsightActive");
		},
		get subscribe() {
			return take("subscribe");
		},
		get subscribeRunState() {
			return take("subscribeRunState");
		},
		get getSessionStats() {
			return take("getSessionStats");
		},
		get getAdvisorStatusOverview() {
			return take("getAdvisorStatusOverview");
		},
		get getSessionAgents() {
			return take("getSessionAgents");
		},
		get hasQueuedIrcFrom() {
			return take("hasQueuedIrcFrom");
		},
		get hasIrcInterrupts() {
			return take("hasIrcInterrupts");
		},
		get emitIrcRelayObservation() {
			return take("emitIrcRelayObservation");
		},
		get deliverIrcMessage() {
			return take("deliverIrcMessage");
		},
		get waitForIrcReplies() {
			return take("waitForIrcReplies");
		},
		get prompt() {
			return take("prompt");
		},
		get steer() {
			return take("steer");
		},
		get abort() {
			return take("abort");
		},
		get applyAgentModelChange() {
			return take("applyAgentModelChange");
		},
		get reloadContext() {
			return take("reloadContext");
		},
		get renderTranscript() {
			return take("renderTranscript");
		},
		get setWorkPoolYieldItems() {
			return take("setWorkPoolYieldItems");
		},
		get dispose() {
			return take("dispose");
		},
	};
}

type SessionOptions = Partial<
	Pick<
		ConstructorParameters<typeof AgentSession>[0],
		"additionalExtensionPaths" | "agentId" | "asyncJobManager" | "sessionManager" | "settings" | "toolRegistry"
	> & { readonly model: Model<Api> }
>;

export type HostSessions = {
	readonly modelRegistry: ModelRegistry;
	create(options?: SessionOptions): AgentSession;
	disposeAll(): Promise<void>;
	close(): void;
};

export function hostSessions(): HostSessions {
	const db = new Database(":memory:");
	const modelRegistry = new ModelRegistry(new AuthStorage(new SqliteAuthCredentialStore(db)));
	const sessions: AgentSession[] = [];
	return {
		modelRegistry,
		create: (options = {}) => {
			const session = new AgentSession({
				agent: new Agent(options.model === undefined ? {} : { initialState: { model: options.model } }),
				settings: options.settings ?? Settings.isolated(),
				sessionManager: options.sessionManager ?? SessionManager.inMemory(process.cwd()),
				modelRegistry,
				agentId: options.agentId,
				asyncJobManager: options.asyncJobManager,
				additionalExtensionPaths: options.additionalExtensionPaths,
				toolRegistry: options.toolRegistry,
			});
			sessions.push(session);
			return session;
		},
		disposeAll: async () => {
			for (const session of sessions.splice(0)) await session.dispose();
		},
		close: () => db.close(),
	};
}

export type ToolCallOutcome = Pick<ToolCallEventResult, "block" | "reason" | "input">;

const toolCallOutcome: zod.ZodLikeSchema<ToolCallOutcome> = z.object({
	block: z.boolean().optional(),
	reason: z.string().optional(),
	input: z.record(z.string(), z.unknown()).optional(),
});

export type LoadedExtension = {
	readonly extension: Extension;
	readonly events: EventBus;
	readonly runtime: ExtensionRuntime;
	emit(event: ExtensionEvent, ctx: ExtensionContext): Promise<readonly unknown[]>;
	toolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallOutcome | undefined>;
	tool(name: string): ToolDefinition;
};

export async function loadExtension(
	factory: ExtensionFactory,
	options: { readonly cwd?: string; readonly runtime?: ExtensionRuntime; readonly events?: EventBus } = {},
): Promise<LoadedExtension> {
	const events = options.events ?? new EventBus();
	const runtime = options.runtime ?? new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, options.cwd ?? process.cwd(), events, runtime);
	const emit = async (event: ExtensionEvent, ctx: ExtensionContext): Promise<readonly unknown[]> => {
		const results: unknown[] = [];
		for (const handler of extension.handlers.get(event.type) ?? []) results.push(await handler(event, ctx));
		return results;
	};
	return {
		extension,
		events,
		runtime,
		emit,
		toolCall: async (event, ctx) => {
			let outcome: ToolCallOutcome | undefined;
			for (const result of await emit(event, ctx)) {
				if (result === undefined) continue;
				const parsed = toolCallOutcome.safeParse(result);
				if (!parsed.success) throw new Error(`tool_call handler returned ${JSON.stringify(result)}`);
				outcome = parsed.data;
				if (outcome.block === true) return outcome;
			}
			return outcome;
		},
		tool: (name) => {
			const registered = extension.tools.get(name);
			if (registered === undefined) throw new Error(`no ${name} tool was registered`);
			return registered.definition;
		},
	};
}

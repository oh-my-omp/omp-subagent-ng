import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	type Extension,
	type ExtensionAgentIdentity,
	type ExtensionContext,
	type ExtensionEvent,
	type ExtensionFactory,
	type ToolCallEvent,
	type ToolCallEventResult,
	type ToolDefinition,
	z,
	type zod,
} from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";

export const MAIN_AGENT: ExtensionAgentIdentity = { kind: "main", id: "Main", name: "main", depth: 0 };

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

export type ToolCallOutcome = Pick<ToolCallEventResult, "block" | "reason">;

const toolCallOutcome: zod.ZodLikeSchema<ToolCallOutcome> = z.object({ block: z.boolean().optional(), reason: z.string().optional() });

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

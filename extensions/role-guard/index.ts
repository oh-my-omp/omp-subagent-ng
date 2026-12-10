import { z } from "@oh-my-pi/omptype/zod";
import type {
	AgentSession,
	BeforeSubagentSpawnEvent,
	BeforeSubagentSpawnEventResult,
	ExtensionAPI,
	ExtensionContext,
	ToolCallEventResult,
} from "@oh-my-pi/pi-coding-agent";
import { cfgTaskAgentModelOverrides } from "@oh-my-pi/pi-coding-agent/task/settings";
import { strictToolsOf } from "../_shared/agent-definition.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { errorText } from "../_shared/errors.ts";

export const READONLY_AGENT = "task:readonly";

const READONLY_MODEL_SOURCE = "task:low";

const YIELD_TOOL = "yield";

const LSP_READ_ACTIONS: readonly string[] = [
	"diagnostics",
	"definition",
	"references",
	"hover",
	"symbols",
	"type_definition",
	"implementation",
	"status",
	"capabilities",
];

const lspInputSchema = z.object({ action: z.string() }).passthrough();

export function strictToolRefusal(agentName: string, declared: readonly string[], toolName: string, input: unknown): string | undefined {
	if (toolName === YIELD_TOOL) return undefined;
	const allowed = [...declared, YIELD_TOOL].map((tool) => `\`${tool}\``).join(", ");
	if (!declared.includes(toolName)) {
		return `\`${agentName}\` may call only ${allowed}; \`${toolName}\` is not one of its tools. Report what needs it in your \`${YIELD_TOOL}\` payload instead.`;
	}
	if (toolName !== "lsp") return undefined;
	const parsed = lspInputSchema.safeParse(input);
	const action = parsed.success ? parsed.data.action : "";
	if (LSP_READ_ACTIONS.includes(action)) return undefined;
	return `\`${agentName}\` uses \`lsp\` only to read (${LSP_READ_ACTIONS.join(", ")}); \`${action}\` can change files or the language server.`;
}

export function readonlyModel(overrides: Readonly<Record<string, string | string[]>>): string | string[] | undefined {
	if (Object.hasOwn(overrides, READONLY_AGENT)) return undefined;
	return Object.hasOwn(overrides, READONLY_MODEL_SOURCE) ? overrides[READONLY_MODEL_SOURCE] : undefined;
}

export default function roleGuard(pi: ExtensionAPI): void {
	const strictBySession = new WeakMap<AgentSession, Promise<readonly string[] | undefined>>();

	const strictTools = (ctx: ExtensionContext): Promise<readonly string[] | undefined> => {
		const session = callerSession(ctx);
		const cwd = ctx.sessionManager.getCwd();
		if (session === undefined) return strictToolsOf(undefined, cwd, ctx.agent.name);
		const cached = strictBySession.get(session);
		if (cached !== undefined) return cached;
		const pending = strictToolsOf(session, cwd, ctx.agent.name);
		strictBySession.set(session, pending);
		return pending;
	};

	pi.on("tool_call", async (event, ctx): Promise<ToolCallEventResult | undefined> => {
		if (ctx.agent.kind !== "sub") return undefined;
		const declared = await strictTools(ctx);
		if (declared === undefined) return undefined;
		const reason = strictToolRefusal(ctx.agent.name, declared, event.toolName, event.input);
		return reason === undefined ? undefined : { block: true, reason };
	});

	pi.on("before_subagent_spawn", (event: BeforeSubagentSpawnEvent, ctx): BeforeSubagentSpawnEventResult | undefined => {
		if (event.agent !== READONLY_AGENT) return undefined;
		try {
			const settings = callerSession(ctx)?.settings;
			if (settings === undefined) return undefined;
			const model = readonlyModel(cfgTaskAgentModelOverrides.get(settings));
			return model === undefined ? undefined : { model, note: `${READONLY_AGENT} runs on the model set for ${READONLY_MODEL_SOURCE}` };
		} catch (error) {
			pi.logger.warn("omp-subagent-ng role guard: resolving the task:readonly model failed", { error: errorText(error) });
			return undefined;
		}
	});
}

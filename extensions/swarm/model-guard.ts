import { z } from "@oh-my-pi/omptype/zod";
import type {
	AgentSession,
	BeforeSubagentSpawnEvent,
	BeforeSubagentSpawnEventResult,
	ExtensionAPI,
	ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";
import { callerSession, toolSessionOf } from "../_shared/caller-session.ts";
import { completionPrelude, preludeInstaller } from "../_shared/completion-prelude.ts";
import { errorText } from "../_shared/errors.ts";
import { admitSpawn, completionRefusal, requestRefusal } from "../_shared/model-admission.ts";
import { ORCHESTRATOR_AGENT, SWARM_TOOL } from "../_shared/orchestrator.ts";
import type { SessionScope } from "../_shared/session-scope.ts";

const PRELUDE = "omp_subagent_models";

const nestedReason = `\`${ORCHESTRATOR_AGENT}\` is started only by the main agent's \`${SWARM_TOOL}\` tool.`;

const completionSchema = z.object({ model: z.string().nullable().optional() }).passthrough();

function completionModel(parameters: unknown): string | undefined {
	const parsed = completionSchema.safeParse(parameters);
	return parsed.success ? (parsed.data.model ?? undefined) : undefined;
}

function guardSpawn(
	event: BeforeSubagentSpawnEvent,
	ctx: ExtensionContext,
	scope: SessionScope,
): BeforeSubagentSpawnEventResult | undefined {
	const startsOrchestrator = event.agent === ORCHESTRATOR_AGENT;
	if (startsOrchestrator && scope !== "main") return { block: true, reason: nestedReason };
	if (!startsOrchestrator && scope !== "swarm") return undefined;
	const session = callerSession(ctx);
	if (session === undefined) throw new Error(`agent \`${ctx.agent.id}\` has no session in the agent registry`);
	return admitSpawn(session, event);
}

function guardCompletions(pi: ExtensionAPI, session: AgentSession): void {
	const tools = toolSessionOf(session, "eval");
	if (tools === undefined) return;
	const install = preludeInstaller(
		completionPrelude(PRELUDE, async (parameters) => completionRefusal(session, completionModel(parameters))),
	);
	if (install(tools) === "unsupported") {
		pi.logger.error("omp-subagent-ng: this omp version does not load the model check for `completion()` into `eval` cells and flow files");
	}
}

export function installModelGuard(pi: ExtensionAPI, scope: SessionScope): void {
	pi.on("before_subagent_spawn", (event, ctx): BeforeSubagentSpawnEventResult | undefined => {
		try {
			return guardSpawn(event, ctx, scope);
		} catch (error) {
			const reason = `omp-subagent-ng: checking the model of \`${event.agent}\` failed: ${errorText(error)}`;
			pi.logger.warn(reason);
			return { block: true, reason };
		}
	});

	if (scope !== "swarm") return;
	let unhook: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		const session = callerSession(ctx);
		if (session === undefined || unhook !== undefined) return;
		unhook = session.agent.addBeforeModelCallHook(() => {
			const refusal = requestRefusal(session, session.model, session.thinkingLevel);
			if (refusal !== undefined) throw new Error(refusal);
		});
		guardCompletions(pi, session);
	});
	pi.on("session_shutdown", () => {
		unhook?.();
		unhook = undefined;
	});
}

import type {
	BeforeSubagentSpawnEvent,
	BeforeSubagentSpawnEventResult,
	ExtensionAPI,
	ExtensionContext,
	ToolCallEventResult,
} from "@oh-my-pi/pi-coding-agent";
import { cfgDisabledExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { createDeltaStream, type Delta } from "../../omomp-shared/context-delta.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { mainMode } from "../_shared/delegation-mode.ts";
import { errorText } from "../_shared/errors.ts";
import { DELEGATION_TOOLS, ORCHESTRATOR_AGENT, SWARM_MESSAGE_TOOL, SWARM_TOOL } from "../_shared/orchestrator.ts";

export const CORE_ENTRYPOINTS = [
	{ tool: "fork_task", entry: "extensions/fork-task/index.ts" },
	{ tool: "flow", entry: "extensions/flow/index.ts" },
	{ tool: SWARM_TOOL, entry: "extensions/swarm/index.ts" },
	{ tool: SWARM_MESSAGE_TOOL, entry: "extensions/swarm/index.ts" },
] as const;

const FORK_TASK_EXTENSION = "extension-module:fork-task";

const REMEDY =
	"Upgrade the plugin (`omp plugin upgrade omp-subagent-ng`) and restart omp, or hand delegation back to the main agent with `omp plugin config omp-subagent-ng --set delegation=direct`.";

export function missingEntrypoints(registered: ReadonlySet<string>, disabledExtensions: readonly string[]): readonly string[] {
	const forkTaskDisabled = disabledExtensions.includes(FORK_TASK_EXTENSION);
	return CORE_ENTRYPOINTS.filter(({ tool }) => !registered.has(tool) && !(tool === "fork_task" && forkTaskDisabled)).map(
		({ tool, entry }) => `\`${tool}\` (${entry})`,
	);
}

export function integrityProblem(missing: readonly string[]): string | undefined {
	if (missing.length === 0) return undefined;
	return [
		`omp-subagent-ng: swarm delegation is broken in this session: ${missing.join(", ")} did not load.`,
		`The main agent's \`task\`, \`fork_task\` and \`flow\` stay blocked instead of falling back to direct delegation.`,
		REMEDY,
	].join(" ");
}

const nestedReason = `\`${ORCHESTRATOR_AGENT}\` is started only by the main agent's \`${SWARM_TOOL}\` tool. Dispatch the work itself with \`task\` (an agent such as a task tier), \`fork_task\` or \`flow\`.`;

function registeredTools(pi: ExtensionAPI): ReadonlySet<string> {
	return new Set(pi.getAllTools().map((tool) => tool.name));
}

function currentProblem(pi: ExtensionAPI, ctx: ExtensionContext): string | undefined {
	const session = callerSession(ctx);
	const disabled = session === undefined ? [] : cfgDisabledExtensions.get(session.settings);
	return integrityProblem(missingEntrypoints(registeredTools(pi), disabled));
}

async function inSwarmMode(ctx: ExtensionContext): Promise<boolean> {
	return (await mainMode(ctx))?.kind === "swarm";
}

function delegationRefusal(pi: ExtensionAPI, ctx: ExtensionContext, toolName: string): string {
	const problem = currentProblem(pi, ctx);
	if (problem !== undefined) return problem;
	return `In swarm mode the main agent does not call \`${toolName}\` itself: hand the work to an orchestrator with \`${SWARM_TOOL}\`, or send a typed update with \`${SWARM_MESSAGE_TOOL}\`.`;
}

async function guardSpawn(event: BeforeSubagentSpawnEvent, ctx: ExtensionContext): Promise<BeforeSubagentSpawnEventResult | undefined> {
	if (ctx.agent.kind !== "main") return event.agent === ORCHESTRATOR_AGENT ? { block: true, reason: nestedReason } : undefined;
	if (event.agent === ORCHESTRATOR_AGENT || !(await inSwarmMode(ctx))) return undefined;
	return {
		block: true,
		reason: `In swarm mode the main agent does not start \`${event.agent}\` itself: hand the work to an orchestrator with \`${SWARM_TOOL}\`, or send a typed update with \`${SWARM_MESSAGE_TOOL}\`.`,
	};
}

export default function delegationGuard(pi: ExtensionAPI): void {
	const stream = createDeltaStream("omp-subagent-ng/delegation");
	const fail = (stage: string, error: unknown): undefined => {
		pi.logger.warn(`omp-subagent-ng delegation guard: ${stage} failed`, { error: errorText(error) });
		return undefined;
	};

	const launching = new Set<string>();

	pi.on("before_subagent_spawn", (event, ctx) => guardSpawn(event, ctx).catch((error: unknown) => fail("the spawn check", error)));
	pi.on("tool_call", async (event, ctx): Promise<ToolCallEventResult | undefined> => {
		if (ctx.agent.kind !== "main") return undefined;
		if (event.toolName === SWARM_TOOL) {
			launching.add(event.toolCallId);
			return undefined;
		}
		if (!DELEGATION_TOOLS.some((tool) => tool === event.toolName)) return undefined;
		if (event.toolName === "task" && launching.has(event.toolCallId)) return undefined;
		try {
			return (await inSwarmMode(ctx)) ? { block: true, reason: delegationRefusal(pi, ctx, event.toolName) } : undefined;
		} catch (error) {
			return fail("the delegation tool check", error);
		}
	});
	pi.on("tool_result", (event) => {
		if (event.toolName === SWARM_TOOL) launching.delete(event.toolCallId);
	});
	pi.on("turn_start", () => {
		stream.turnStarted();
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		try {
			if (!(await inSwarmMode(ctx))) return undefined;
			const problem = currentProblem(pi, ctx);
			const delta: Delta = problem === undefined ? { kind: "none" } : { kind: "text", body: problem };
			const reminder = stream.atPrompt(ctx, delta);
			if (reminder !== undefined && problem !== undefined) {
				pi.logger.error(problem);
				if (ctx.hasUI) ctx.ui.notify(problem, "error");
			}
			return reminder;
		} catch (error) {
			return fail("the integrity reminder", error);
		}
	});
}

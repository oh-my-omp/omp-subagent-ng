import type {
	BeforeSubagentSpawnEvent,
	BeforeSubagentSpawnEventResult,
	ExtensionAPI,
	ExtensionContext,
	ToolCallEventResult,
} from "@oh-my-pi/pi-coding-agent";
import { createDeltaStream, type Delta } from "../../omomp-shared/context-delta.ts";
import { errorText } from "../_shared/errors.ts";
import { ORCHESTRATOR_AGENT, SWARM_TOOL } from "../_shared/orchestrator.ts";
import { mainMode } from "../swarm/settings.ts";
import { DELEGATION_TOOLS, SWARM_MESSAGE_TOOL } from "../swarm/tools.ts";

export const CORE_ENTRYPOINTS = [
	{ tool: "fork_task", entry: "extensions/fork-task/index.ts" },
	{ tool: "flow", entry: "extensions/flow/index.ts" },
	{ tool: SWARM_TOOL, entry: "extensions/swarm/index.ts" },
	{ tool: SWARM_MESSAGE_TOOL, entry: "extensions/swarm/index.ts" },
] as const;

const REMEDY =
	"Upgrade the plugin (`omp plugin upgrade omp-subagent-ng`) and restart omp, or hand delegation back to the main agent with `omp plugin config omp-subagent-ng --set delegation=direct`.";

const DELEGATING = new Set<string>(DELEGATION_TOOLS);

export function missingEntrypoints(registered: ReadonlySet<string>): readonly string[] {
	return CORE_ENTRYPOINTS.filter(({ tool }) => !registered.has(tool)).map(({ tool, entry }) => `\`${tool}\` (${entry})`);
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

async function inSwarmMode(ctx: ExtensionContext): Promise<boolean> {
	return (await mainMode(ctx))?.kind === "swarm";
}

function delegationRefusal(pi: ExtensionAPI, toolName: string): string {
	const problem = integrityProblem(missingEntrypoints(registeredTools(pi)));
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

	const report = async (ctx: ExtensionContext): Promise<void> => {
		if (!(await inSwarmMode(ctx))) return;
		const problem = integrityProblem(missingEntrypoints(registeredTools(pi)));
		if (problem === undefined) return;
		pi.logger.error(problem);
		if (ctx.hasUI) ctx.ui.notify(problem, "error");
	};

	pi.on("before_subagent_spawn", (event, ctx) => guardSpawn(event, ctx).catch((error: unknown) => fail("the spawn check", error)));
	pi.on("tool_call", async (event, ctx): Promise<ToolCallEventResult | undefined> => {
		if (ctx.agent.kind !== "main" || !DELEGATING.has(event.toolName)) return undefined;
		try {
			return (await inSwarmMode(ctx)) ? { block: true, reason: delegationRefusal(pi, event.toolName) } : undefined;
		} catch (error) {
			return fail("the delegation tool check", error);
		}
	});
	pi.on("session_start", (_event, ctx) => report(ctx).catch((error: unknown) => fail("the startup integrity check", error)));
	pi.on("session_switch", (_event, ctx) => report(ctx).catch((error: unknown) => fail("the startup integrity check", error)));
	pi.on("turn_start", () => {
		stream.turnStarted();
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		try {
			if (!(await inSwarmMode(ctx))) return undefined;
			const problem = integrityProblem(missingEntrypoints(registeredTools(pi)));
			const delta: Delta = problem === undefined ? { kind: "none" } : { kind: "text", body: problem };
			return stream.atPrompt(ctx, delta);
		} catch (error) {
			return fail("the integrity reminder", error);
		}
	});
}

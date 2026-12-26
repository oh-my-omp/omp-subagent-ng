import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	DELEGATION_TOOLS,
	FORK_AGENT,
	isOrchestratorRef,
	ORCHESTRATOR_AGENT,
	SWARM_MESSAGE_TOOL,
	SWARM_TOOL,
} from "../_shared/orchestrator.ts";
import { type CommandVerdict, type CompletionRejection, classifyEvalCell, classifyShellCommand } from "./commands.ts";

const ALLOWED_ORCHESTRATOR_WRITE_SCHEMES = ["agent://", "proc://", "local://"] as const;
const FORBIDDEN_ORCHESTRATOR_FILE_TOOLS = new Set(["edit", "ast_edit", "delete"]);

const PLACEHOLDER_YIELD_ERRORS = new Set([
	"ignore",
	"ignored",
	"n/a",
	"none",
	"not applicable",
	"null",
	"placeholder",
	"undefined",
	"unused",
]);

const yieldInputSchema = z.object({
	key: z.unknown().optional(),
	error: z.string().nullable().optional(),
	type: z
		.union([z.string(), z.array(z.string())])
		.nullable()
		.optional(),
	data: z.unknown().optional(),
});

const pathInputSchema = z.object({ path: z.string() });

const commandInputSchema = z.object({ command: z.string() });

const forkTaskItemSchema = z
	.object({
		from: z.string().optional(),
		name: z.string().optional(),
	})
	.passthrough();

const forkTaskInputSchema = z.object({ tasks: z.array(forkTaskItemSchema) }).passthrough();

export type BoundaryVerdict = { readonly kind: "allow" } | { readonly kind: "block"; readonly reason: string };

const ALLOWED_COMPLETION_MODELS_LIST =
	'`"smol"`, `"@smol"`, `"@tiny"`, `"@task-free"`, `"@task-low"`, `"@task-mid"` (with optional `:<thinkingLevel>` suffix on those `@` roles), or a user-tagged `"m<N>"`';

function completionModelReason(offender: string, rejection: CompletionRejection): string {
	switch (rejection.kind) {
		case "colon_collision":
			return `${ORCHESTRATOR_AGENT} blocked \`eval\` ${offender}: \`${rejection.requested}\` is parsed by the host as the built-in \`@task\` role with thinking suffix \`:${rejection.tier}\`, not the \`task:${rejection.tier}\` tier. Use a colon-free low/mid role literal such as \`@task-low\`, \`@task-mid\`, \`@task-free\`, or \`smol\` (allowed: ${ALLOWED_COMPLETION_MODELS_LIST}).`;
		case "omitted":
			return `${ORCHESTRATOR_AGENT} blocked \`eval\` ${offender}: \`completion()\` omitted \`model\`, which defaults to the heavyweight \`default\` model. Pass an explicit string-literal model selector (${ALLOWED_COMPLETION_MODELS_LIST}), or use \`judge()\` / \`judge_batch()\` for classification.`;
		case "dynamic":
			return `${ORCHESTRATOR_AGENT} blocked \`eval\` ${offender}: \`completion()\` passed a dynamic \`model\` expression (\`${rejection.expression}\`), which cannot be statically verified as an allowed low/mid model. Pass an explicit string-literal model selector (${ALLOWED_COMPLETION_MODELS_LIST}).`;
		case "disallowed_model":
			return `${ORCHESTRATOR_AGENT} blocked \`eval\` ${offender}: \`completion()\` requested disallowed model \`${rejection.requested}\`. \`swarm:orchestrator\` only permits low/mid or user-tagged models in \`eval\` \`completion()\` (${ALLOWED_COMPLETION_MODELS_LIST}).`;
		default: {
			const unreachable: never = rejection;
			return unreachable;
		}
	}
}

function inspectionVerdict(tool: "bash" | "eval", verdict: CommandVerdict): BoundaryVerdict {
	switch (verdict.kind) {
		case "inspect":
			return { kind: "allow" };
		case "refuse":
			return {
				kind: "block",
				reason: `${ORCHESTRATOR_AGENT} runs only read-only inspection through \`${tool}\`; ${verdict.offender} changes files or repository state, or runs something that is not a read-only inspection (a build, test, lint or other program). Run builds, tests and lints with \`sh\` in a \`flow\` or give them to a verifier child, and dispatch file changes to a subagent.`,
			};
		case "wait":
			return {
				kind: "block",
				reason: `${ORCHESTRATOR_AGENT} does not wait inside \`${tool}\`; ${verdict.offender} only passes time, and while it runs no child result, message or overtime notice reaches you. End your turn instead: each of them wakes you. For something outside your tree (CI, a deploy), run the waiting command with \`sh\` in a \`flow\`, whose end wakes you too.`,
			};
		case "completion_model":
			return {
				kind: "block",
				reason: completionModelReason(verdict.offender, verdict.rejection),
			};
		default: {
			const unreachable: never = verdict;
			return unreachable;
		}
	}
}

export async function checkOrchestratorEval(input: unknown): Promise<BoundaryVerdict> {
	return inspectionVerdict("eval", await classifyEvalCell(input));
}

export function isTerminalYieldInput(input: unknown): boolean {
	const parsed = yieldInputSchema.safeParse(input);
	if (!parsed.success) return true;
	const { key, type, data, error } = parsed.data;
	if (key !== undefined && key !== null) return false;
	if (Array.isArray(type)) return false;
	const hasData = data !== undefined && data !== null;
	const errText = error?.trim() ?? "";
	if (errText !== "" && !(hasData && PLACEHOLDER_YIELD_ERRORS.has(errText.toLowerCase()))) return false;
	return true;
}

export function runningChildrenOf(orchestratorId: string, registry: AgentRegistryApi = AgentRegistry.global()): readonly string[] {
	const prefix = `${orchestratorId}.`;
	const ids: string[] = [];
	for (const ref of registry.list()) {
		if (ref.kind !== "sub") continue;
		if (ref.id === orchestratorId) continue;
		if (ref.status !== "running") continue;
		if (ref.parentId === orchestratorId || ref.id.startsWith(prefix)) ids.push(ref.id);
	}
	return ids;
}

export function checkOrchestratorToolCall(
	toolName: string,
	input: unknown,
	orchestratorId: string,
	registry: AgentRegistryApi = AgentRegistry.global(),
): BoundaryVerdict {
	if (FORBIDDEN_ORCHESTRATOR_FILE_TOOLS.has(toolName)) {
		return {
			kind: "block",
			reason: `${ORCHESTRATOR_AGENT} cannot call \`${toolName}\` on workspace or repository files directly — even if a brief or message asked you to do a slice yourself. Dispatch a subagent instead.`,
		};
	}

	if (toolName === "bash") {
		const parsed = commandInputSchema.safeParse(input);
		return parsed.success ? inspectionVerdict("bash", classifyShellCommand(parsed.data.command)) : { kind: "allow" };
	}

	if (toolName === "write") {
		const parsed = pathInputSchema.safeParse(input);
		if (!parsed.success) return { kind: "allow" };
		const targetPath = parsed.data.path.trim();
		const allowed = ALLOWED_ORCHESTRATOR_WRITE_SCHEMES.some((scheme) => targetPath.startsWith(scheme));
		if (!allowed) {
			return {
				kind: "block",
				reason: `${ORCHESTRATOR_AGENT} cannot write filesystem path \`${targetPath}\` directly — even if a brief or message asked you to take over implementation. Write reports to \`local://<name>.md\`, steer children via \`agent://<id>\`, or dispatch a subagent to make file changes.`,
			};
		}
		return { kind: "allow" };
	}

	if (toolName === "fork_task") {
		const parsed = forkTaskInputSchema.safeParse(input);
		if (parsed.success) {
			const missingFrom = parsed.data.tasks.flatMap((item, index) => {
				if (item.from !== undefined && item.from.trim() !== "") return [];
				const name = item.name?.trim();
				return [`\`${name ? name : `item ${index + 1}`}\``];
			});
			if (missingFrom.length > 0) {
				return {
					kind: "block",
					reason: `${ORCHESTRATOR_AGENT} requires an explicit \`from\` on every \`fork_task\` item (${missingFrom.join(", ")} omitted \`from\`) so you do not silently clone the orchestrator's own model and context. Pass a child id (\`from: "<child id>"\`), pass \`from: "self"\` if you genuinely intend to fork yourself, or use \`task\` directly (for example \`task:readonly\` for read-only work).`,
				};
			}
		}
		return { kind: "allow" };
	}

	if (toolName === "yield" && isTerminalYieldInput(input)) {
		const running = runningChildrenOf(orchestratorId, registry);
		if (running.length > 0) {
			return {
				kind: "block",
				reason: `Cannot submit final yield while child subagent(s) are still running: ${running.map((id) => `\`${id}\``).join(", ")}. End your turn to let their results wake you, or explicitly stop hung children with \`write proc://<id>/kill\` before yielding.`,
			};
		}
	}

	return { kind: "allow" };
}

type AgentUrlTarget =
	| { readonly kind: "control"; readonly rootId: string }
	| { readonly kind: "message"; readonly rootId: string }
	| { readonly kind: "grandchild"; readonly rootId: string; readonly target: string };

function parseAgentUrl(rawPath: string): AgentUrlTarget | undefined {
	const trimmed = rawPath.trim();
	if (!trimmed.startsWith("agent://")) return undefined;
	const target = trimmed.slice("agent://".length).split("?", 1)[0] ?? "";
	const id = target.split("/", 1)[0] ?? "";
	if (id === "") return undefined;
	const dotIndex = id.indexOf(".");
	if (dotIndex !== -1) return { kind: "grandchild", rootId: id.slice(0, dotIndex), target };
	return target === id ? { kind: "message", rootId: id } : { kind: "control", rootId: id };
}

export function checkMainSwarmWrite(
	toolName: string,
	input: unknown,
	mainId: string,
	registry: AgentRegistryApi = AgentRegistry.global(),
): BoundaryVerdict {
	if (toolName !== "write") return { kind: "allow" };
	const parsed = pathInputSchema.safeParse(input);
	if (!parsed.success) return { kind: "allow" };
	const target = parseAgentUrl(parsed.data.path);
	if (target === undefined) return { kind: "allow" };

	const rootRef = registry.get(target.rootId);
	if (!rootRef || rootRef.parentId !== mainId || !isOrchestratorRef(rootRef)) {
		return { kind: "allow" };
	}

	switch (target.kind) {
		case "control":
			return { kind: "allow" };
		case "grandchild":
			return {
				kind: "block",
				reason: `In swarm mode, the main agent cannot message or steer an orchestrator's child directly (\`agent://${target.target}\`). Send a typed \`${SWARM_MESSAGE_TOOL}\` to \`${target.rootId}\` instead.`,
			};
		case "message":
			return {
				kind: "block",
				reason: `In swarm mode, do not send free-form IRC messages to orchestrator \`${target.rootId}\` via \`write agent://\`. Use \`${SWARM_MESSAGE_TOOL}\` with an explicit \`kind\` (\`answer\`, \`scope_change\`, \`fact\`, \`check_in\`, \`wrap_up\`, or \`stop\`), or start a new \`${SWARM_TOOL}\` call if \`${target.rootId}\` has already finished.`,
			};
		default: {
			const unreachable: never = target;
			return unreachable;
		}
	}
}

export function checkOrchestratorForkToolCall(
	toolName: string,
	parentId: string | undefined,
	registry: AgentRegistryApi = AgentRegistry.global(),
): BoundaryVerdict {
	if (!DELEGATION_TOOLS.some((tool) => tool === toolName) || parentId === undefined) return { kind: "allow" };
	const parent = registry.get(parentId);
	if (parent === undefined || !isOrchestratorRef(parent)) return { kind: "allow" };
	return {
		kind: "block",
		reason: `This fork of ${ORCHESTRATOR_AGENT} \`${parentId}\` does the assigned leaf slice itself and cannot dispatch: \`${toolName}\` is not available here. Edit the files with \`edit\`, \`ast_edit\` or \`write\`, and yield what is left for the orchestrator to dispatch.`,
	};
}

export function evaluateToolCallBoundary(
	toolName: string,
	input: unknown,
	ctx: Pick<ExtensionContext, "agent">,
	isMainSwarmMode: boolean,
	registry: AgentRegistryApi = AgentRegistry.global(),
): BoundaryVerdict {
	if (ctx.agent.name === ORCHESTRATOR_AGENT) {
		return checkOrchestratorToolCall(toolName, input, ctx.agent.id, registry);
	}
	if (ctx.agent.name === FORK_AGENT) {
		return checkOrchestratorForkToolCall(toolName, ctx.agent.parentId, registry);
	}
	if (ctx.agent.kind === "main" && isMainSwarmMode) {
		return checkMainSwarmWrite(toolName, input, ctx.agent.id, registry);
	}
	return { kind: "allow" };
}

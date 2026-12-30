import type { AgentSession, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

export function callerSession(ctx: Pick<ExtensionContext, "agent">): AgentSession | undefined {
	const session = AgentRegistry.global().get(ctx.agent.id)?.session;
	return session && isLocalAgentSession(session) ? session : undefined;
}

const holdsToolSession = (tool: object): tool is { readonly session: ToolSession } =>
	"session" in tool && typeof tool.session === "object" && tool.session !== null && "settings" in tool.session;

export function toolSessionOf(session: AgentSession, toolName: "eval" | "task"): ToolSession | undefined {
	const tool = session.getToolByName(toolName);
	return tool !== undefined && holdsToolSession(tool) ? tool.session : undefined;
}

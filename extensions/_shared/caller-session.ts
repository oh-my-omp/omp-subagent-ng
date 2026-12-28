import type { AgentSession, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

export function callerSession(ctx: ExtensionContext): AgentSession | undefined {
	const session = AgentRegistry.global().get(ctx.agent.id)?.session;
	return session && isLocalAgentSession(session) ? session : undefined;
}

const isEvalTool = (tool: object): tool is { readonly session: ToolSession } =>
	"session" in tool && typeof tool.session === "object" && tool.session !== null && "settings" in tool.session;

export function evalToolSession(session: AgentSession): ToolSession | undefined {
	const tool = session.getToolByName("eval");
	return tool !== undefined && isEvalTool(tool) ? tool.session : undefined;
}

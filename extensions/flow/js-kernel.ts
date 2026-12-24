import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { invokeJsTool } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import jsBackend, { resolveJsKernelIdentity } from "@oh-my-pi/pi-coding-agent/eval/js/index";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { Ports } from "./drive.ts";
import { passOf } from "./journal.ts";
import { loadCode, PASS_TOOL } from "./kernel.ts";
import { compileFlow } from "./types.ts";

type EvalTool = { readonly session: ToolSession };

const isEvalTool = (tool: object): tool is EvalTool =>
	"session" in tool && typeof tool.session === "object" && tool.session !== null && "settings" in tool.session;

export type KernelPorts = Pick<Ports, "load" | "pass">;

export function jsKernelOf(parent: AgentSession): KernelPorts | undefined {
	const tool = parent.getToolByName("eval");
	if (tool === undefined || !isEvalTool(tool)) return undefined;
	const { session } = tool;
	return {
		load: async (source, signal) => {
			const compiled = compileFlow(source);
			if (!compiled.ok) return compiled.problems.join("\n");
			const { ownerId } = resolveJsKernelIdentity(session);
			const result = await jsBackend.execute(loadCode(compiled.code), {
				cwd: parent.sessionManager.getCwd(),
				sessionId: parent.getEvalSessionId(),
				sessionFile: parent.sessionManager.getSessionFile(),
				kernelOwnerId: ownerId,
				signal,
				session,
				reset: false,
				onChunk: () => {},
			});
			return result.exitCode === 0 ? undefined : result.output.trim();
		},
		pass: async (goal, results, signal) => {
			try {
				const reply = await invokeJsTool(
					{ op: "call", name: PASS_TOOL, args: { goal, results } },
					{ sessionKey: resolveJsKernelIdentity(session).sessionKey, session, signal },
				);
				if (!reply.ok) return reply.error.includes(PASS_TOOL) ? { kind: "lost" } : { kind: "broken", error: reply.error };
				return { kind: "passed", pass: passOf("value" in reply ? reply.value : undefined) };
			} catch (error) {
				if (error instanceof Error && error.name === "EvalKernelNotRunningError") return { kind: "lost" };
				throw error;
			}
		},
	};
}

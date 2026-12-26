import type { AgentSession, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { callerSession } from "../_shared/caller-session.ts";
import { errorText } from "../_shared/errors.ts";
import { resolveActiveBoundModels } from "./render.ts";
import { attachOrchestratorKbTopics } from "./topics.ts";

export default function orchestratorKb(pi: ExtensionAPI): void {
	const activeModelsBySession = new WeakMap<AgentSession, ReadonlySet<string>>();

	const bindTopics = (ctx: ExtensionContext): void => {
		try {
			const session = callerSession(ctx);
			if (session === undefined) return;
			const cwd = ctx.cwd ?? session.sessionManager.getCwd();
			void resolveActiveBoundModels(session, cwd)
				.then((models) => {
					activeModelsBySession.set(session, models);
				})
				.catch((error: unknown) => {
					pi.logger.warn("orchestrator-kb: resolving active bound models failed", { error: errorText(error) });
				});
			attachOrchestratorKbTopics(session, {
				cwd,
				activeModels: () => activeModelsBySession.get(session),
			});
		} catch (error) {
			pi.logger.warn("orchestrator-kb: attaching help://task topics failed", { error: errorText(error) });
		}
	};

	pi.on("session_start", (_event, ctx) => {
		bindTopics(ctx);
	});
	pi.on("session_switch", (_event, ctx) => {
		bindTopics(ctx);
	});
}

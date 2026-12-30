import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { parseTodoOvertimeReport, TODO_OVERTIME_EVENT } from "../../omomp-shared/todo-overtime.ts";
import { gated } from "../_shared/activation.ts";
import { errorText } from "../_shared/errors.ts";
import { overtimeNotice } from "./notice.ts";
import { openOvertimeRelay } from "./relay.ts";

export const OVERTIME_NOTICE_TYPE = "omp-subagent-ng.todo-overtime";

const addressOf = (agentId: string | undefined): string | undefined =>
	agentId === undefined ? undefined : AgentRegistry.global().get(agentId)?.session?.instanceKey;

export default gated((pi) => {
	installTodoOvertime(pi);
});

export function installTodoOvertime(pi: ExtensionAPI): void {
	let context: ExtensionContext | undefined;
	const bind = (_event: unknown, ctx: ExtensionContext): void => {
		context = ctx;
	};
	pi.on("session_start", bind);
	pi.on("before_agent_start", bind);
	const relay = openOvertimeRelay({
		address: () => addressOf(context?.agent.id),
		receive: (notice) => {
			const canQuery = pi.getAllTools().some((tool) => tool.name === "session_query");
			const { agentId, title, notice: number, overrun } = notice.overtime;
			pi.sendMessage(
				{
					customType: OVERTIME_NOTICE_TYPE,
					content: overtimeNotice(notice, canQuery),
					display: true,
					attribution: "agent",
					details: { agentId, title, notice: number, overrun },
				},
				{ deliverAs: "aside", triggerTurn: true },
			);
		},
		failed: (error) => {
			pi.logger.warn("omp-subagent-ng could not deliver a todo overtime notice", { to: context?.agent.id, error: errorText(error) });
		},
	});
	const unsubscribe = pi.events.on(TODO_OVERTIME_EVENT, (value) => {
		const report = parseTodoOvertimeReport(value);
		if (report === undefined || context === undefined) return;
		const { agent, sessionManager } = context;
		if (agent.kind !== "sub" || agent.id !== report.overtime.agentId) return;
		const parent = addressOf(agent.parentId);
		if (parent === undefined) return;
		report.take(
			relay.send(parent, {
				overtime: report.overtime,
				agentName: agent.name,
				sessionFile: sessionManager.getSessionFile() ?? null,
			}),
		);
	});
	pi.on("session_shutdown", () => {
		unsubscribe();
		relay.close();
	});
}

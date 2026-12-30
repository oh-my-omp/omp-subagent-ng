import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { gated } from "../_shared/activation.ts";
import { createDispatchJudge, type DispatchJudgeOptions, extensionLogger, parseTaskCall } from "../_shared/dispatch-gates.ts";
import { errorText } from "../_shared/errors.ts";
import { strictWhenSchemaGiven } from "../_shared/schema-mode.ts";

export type TaskSplitCheckPorts = Pick<DispatchJudgeOptions, "ask" | "declares" | "memory">;

export default gated((pi, scope) => {
	if (scope === "swarm") installTaskSplitCheck(pi, {});
});

export function installTaskSplitCheck(pi: ExtensionAPI, ports: TaskSplitCheckPorts): void {
	const judge = createDispatchJudge({
		log: extensionLogger(pi),
		logPrefix: "task-split-check",
		...ports,
	});

	const blocked = async (input: unknown, ctx: ExtensionContext): Promise<string | null> => {
		try {
			const call = parseTaskCall(input);
			return call === null ? null : await judge.inspect(call, ctx);
		} catch (error) {
			pi.logger.warn("task-split-check skipped a task call", { error: errorText(error) });
			return null;
		}
	};

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "task") return undefined;
		const reason = await blocked(event.input, ctx);
		if (reason !== null) return { block: true, reason };
		const input = strictWhenSchemaGiven(event.input);
		return input === undefined ? undefined : { input };
	});
}

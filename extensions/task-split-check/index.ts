import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createDispatchJudge, extensionLogger, parseTaskCall } from "../_shared/dispatch-gates.ts";
import { errorText } from "../_shared/errors.ts";

export default function taskSplitCheck(pi: ExtensionAPI): void {
	const judge = createDispatchJudge({
		log: extensionLogger(pi),
		logPrefix: "task-split-check",
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "task") return undefined;
		try {
			const call = parseTaskCall(event.input);
			if (call === null) return undefined;
			const reason = await judge.inspect(call, ctx);
			return reason === null ? undefined : { block: true, reason };
		} catch (error) {
			pi.logger.warn("task-split-check skipped a task call", { error: errorText(error) });
			return undefined;
		}
	});
}

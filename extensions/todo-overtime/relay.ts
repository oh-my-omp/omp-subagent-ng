import { z } from "@oh-my-pi/pi-coding-agent";
import { parseTodoOvertime, type TodoOvertimeOutcome } from "../../omomp-shared/todo-overtime.ts";
import type { OvertimeNotice } from "./notice.ts";

const CHANNEL = "omp-subagent-ng:todo-overtime";

export const RECEIPT_TIMEOUT_MS = 5_000;

const envelopeSchema = z.union([
	z.object({
		kind: z.literal("notice"),
		id: z.string(),
		to: z.string(),
		agentName: z.string(),
		sessionFile: z.string().nullable(),
		overtime: z.unknown(),
	}),
	z.object({ kind: z.literal("receipt"), id: z.string() }),
]);

export type OvertimeRelay = {
	readonly send: (to: string, notice: OvertimeNotice) => Promise<TodoOvertimeOutcome>;
	readonly close: () => void;
};

export function openOvertimeRelay(options: {
	readonly address: () => string | undefined;
	readonly receive: (notice: OvertimeNotice) => void;
	readonly failed: (error: unknown) => void;
}): OvertimeRelay {
	const channel = new BroadcastChannel(CHANNEL);
	channel.unref();
	const waiting = new Map<string, (outcome: TodoOvertimeOutcome) => void>();
	channel.onmessage = ({ data }: { readonly data: unknown }) => {
		const parsed = envelopeSchema.safeParse(data);
		if (!parsed.success) return;
		const envelope = parsed.data;
		if (envelope.kind === "receipt") {
			waiting.get(envelope.id)?.("delivered");
			return;
		}
		if (envelope.to !== options.address()) return;
		const overtime = parseTodoOvertime(envelope.overtime);
		if (overtime === undefined) return;
		try {
			options.receive({ overtime, agentName: envelope.agentName, sessionFile: envelope.sessionFile });
		} catch (error) {
			options.failed(error);
			return;
		}
		channel.postMessage({ kind: "receipt", id: envelope.id });
	};
	return {
		send: (to, notice) => {
			const id = crypto.randomUUID();
			const { promise, resolve } = Promise.withResolvers<TodoOvertimeOutcome>();
			const timer = setTimeout(() => resolve("undelivered"), RECEIPT_TIMEOUT_MS);
			timer.unref();
			waiting.set(id, resolve);
			channel.postMessage({ kind: "notice", id, to, ...notice });
			return promise.finally(() => {
				clearTimeout(timer);
				waiting.delete(id);
			});
		},
		close: () => {
			channel.close();
			for (const settle of waiting.values()) settle("undelivered");
		},
	};
}

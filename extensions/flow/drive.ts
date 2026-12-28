import { type Journal, type Row, resultsOf } from "./journal.ts";
import type { Call, Json, Known, Pass } from "./kernel.ts";

export type Reply =
	| { readonly kind: "passed"; readonly pass: Pass }
	| { readonly kind: "lost" }
	| { readonly kind: "broken"; readonly error: string };

export type AgentCall = Extract<Call, { readonly kind: "agent" }>;

export type Ports = {
	readonly load: (source: string, signal: AbortSignal) => Promise<string | undefined>;
	readonly pass: (goal: Json, results: Readonly<Record<string, Known>>, signal: AbortSignal) => Promise<Reply>;
	readonly admit: (calls: readonly AgentCall[]) => Promise<string | undefined>;
	readonly dispatch: (row: Row, cutSession: string | undefined, signal: AbortSignal) => Promise<Known | undefined>;
};

export async function drive(journal: Journal, ports: Ports, signal: AbortSignal): Promise<void> {
	const active = new Map<string, Promise<void>>();
	const calls = new AbortController();
	const stopped = Promise.withResolvers<void>();
	const abort = (): void => {
		calls.abort();
		stopped.resolve();
	};
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	let wake: () => void = () => {};

	const run = async (row: Row, cutSession: string | undefined): Promise<void> => {
		const known = await ports
			.dispatch(row, cutSession, calls.signal)
			.catch((error: unknown): Known => ({ kind: "error", error: error instanceof Error ? error.message : String(error) }));
		active.delete(row.key);
		if (!calls.signal.aborted)
			journal.add({ kind: "settled", n: row.n, known: known ?? { kind: "error", error: "the call was cancelled" } });
		wake();
	};

	let loaded = false;
	let losses = 0;
	try {
		while (!signal.aborted) {
			const changed = Promise.withResolvers<void>();
			wake = changed.resolve;
			if (!loaded) {
				const problem = await ports.load(journal.source, signal);
				if (signal.aborted) return;
				if (problem !== undefined) return journal.add({ kind: "threw", error: `the flow file did not load: ${problem}`, keys: [] });
				loaded = true;
			}
			const reply = await ports.pass(journal.state.goal, resultsOf(journal.state), signal);
			if (signal.aborted) return;
			if (reply.kind === "lost") {
				losses += 1;
				if (losses > 2) return journal.add({ kind: "threw", error: "the JavaScript kernel ended each time the flow ran in it", keys: [] });
				loaded = false;
				continue;
			}
			losses = 0;
			if (reply.kind === "broken") return journal.add({ kind: "threw", error: reply.error, keys: [] });
			const { pass } = reply;
			switch (pass.kind) {
				case "done":
					return journal.add({ kind: "done", value: pass.value });
				case "threw":
					return journal.add({ kind: "threw", error: pass.error, keys: pass.keys });
				case "waiting": {
					const round = pass.wanted.filter(({ key }) => !active.has(key) && journal.state.rows.get(key)?.known === undefined);
					const agents = round.flatMap(({ call }) => (call.kind === "agent" ? [call] : []));
					const refusal = agents.length === 0 ? undefined : await Promise.race([ports.admit(agents), stopped.promise]);
					if (signal.aborted) return;
					if (refusal !== undefined) {
						await Promise.all(active.values());
						if (signal.aborted) return;
						return journal.add({ kind: "threw", error: refusal, keys: [] });
					}
					for (const { key, call } of round) {
						const cutSession = journal.state.rows.get(key)?.session;
						const row: Row = { n: journal.state.calls + 1, key, call, session: undefined, known: undefined };
						journal.add({ kind: "called", n: row.n, key, call });
						active.set(key, run(row, cutSession));
					}
					break;
				}
				default: {
					const unreachable: never = pass;
					return unreachable;
				}
			}
			await Promise.race([changed.promise, stopped.promise]);
		}
	} finally {
		signal.removeEventListener("abort", abort);
		calls.abort();
		await Promise.all(active.values());
	}
}

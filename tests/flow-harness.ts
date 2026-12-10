import { expect } from "bun:test";
import type { Json } from "../extensions/flow/defs.ts";
import type { Firing } from "../extensions/flow/plan.ts";
import { type Action, definitionKey, modelKey, type Outcome, replay } from "../extensions/flow/state.ts";
import { Store } from "../extensions/flow/store.ts";

export const HANDOFF: Json = { did: "work", decided: [], unverified: [] };
export const done = (value: Json): Outcome => ({ kind: "done", value, handoff: HANDOFF });
export const failed = (name: string): Outcome => ({ kind: "failed", name, reason: `${name} happened` });
export const rejected = (output: string): Outcome => ({ kind: "rejected", output });
export const split = (...parts: Json[]): Outcome => ({ kind: "split", parts, handoff: HANDOFF });

export const OUT: Json = { type: "object" };
export const SCOUT: Json = { agent: "task:low", brief: "Slice {{issue}}", in: { issue: "input.issue" }, out: OUT };
export const WORK: Json = { agent: "task:low", brief: "Do {{slice}}", in: { slice: "scout.slices[]" }, out: OUT };
export const GATE: Json = { command: "check {{results}}", in: { results: "work" } };
export const SPLITTING: Json = {
	agent: "task:low",
	brief: "Do {{slice}} for {{issue}}",
	in: { slice: "scout.slices[]", issue: "input.issue" },
	out: OUT,
	splits: 2,
	isolated: true,
};

export const agent = (name: string, definition: string, model: string): Record<string, string> => ({
	[definitionKey(name)]: definition,
	[modelKey(name)]: model,
});

export function foldMismatch(store: Store, log: readonly Action[]): string[] {
	const rebuilt = new Store([...log], () => {});
	return [
		...(Bun.deepEquals(replay(log), store.state) ? [] : ["replay(log)"]),
		...(Bun.deepEquals(rebuilt.state, store.state) ? [] : ["new Store(log).state"]),
		...(Bun.deepEquals(rebuilt.everything(), store.everything()) ? [] : ["new Store(log).everything()"]),
	];
}

const opened = new Map<Action[], Store>();

export function expectOpenedStoresFold(): void {
	const stores = [...opened];
	opened.clear();
	for (const [log, store] of stores) expect(foldMismatch(store, log)).toEqual([]);
}

export type OpenFlow = {
	readonly store: Store;
	readonly log: Action[];
	readonly keys: (firings: readonly Firing[]) => string[];
	readonly fire: () => string[];
};

export function open(log: Action[] = []): OpenFlow {
	const store = new Store(log, (action) => log.push(action));
	opened.set(log, store);
	store.observe({ ...agent("task:low", "low-1", "cheap"), ...agent("task:mid", "mid-1", "middle") });
	const keys = (firings: readonly Firing[]): string[] => firings.map((firing) => `${firing.key}@${firing.attempt}`);
	return { store, log, keys, fire: () => keys(store.advance()) };
}

export function splitting(): OpenFlow {
	const flow = open();
	flow.store.submit({
		kind: "define",
		boxes: {
			scout: SCOUT,
			work: SPLITTING,
			check: { command: "check {{w}}", in: { w: "work[]" }, checks: "work" },
			reduce: { command: "all {{all}}", in: { all: "work" } },
		},
	});
	flow.store.submit({ kind: "supply", name: "issue", value: "#1" });
	flow.store.submit({ kind: "run" });
	flow.fire();
	flow.store.settle("scout", 1, done({ slices: ["a", "b"] }));
	flow.fire();
	return flow;
}

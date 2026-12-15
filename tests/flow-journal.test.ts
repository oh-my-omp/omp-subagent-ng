import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendLog, readLog } from "../extensions/flow/journal.ts";
import type { Action, Continuation, Outcome } from "../extensions/flow/state.ts";
import { Store } from "../extensions/flow/store.ts";
import {
	agent,
	done,
	expectOpenedStoresFold,
	failed,
	HANDOFF,
	type OpenFlow,
	OUT,
	open,
	rejected,
	split,
	splitting,
} from "./flow-harness.ts";

afterEach(expectOpenedStoresFold);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-log-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const ACTION_KINDS = {
	answered: true,
	defined: true,
	delivered: true,
	fired: true,
	halted: true,
	idled: true,
	kept: true,
	observed: true,
	resumed: true,
	retracted: true,
	retried: true,
	settled: true,
	spawned: true,
	started: true,
	supplied: true,
	told: true,
} satisfies Record<Action["kind"], true>;

const OUTCOME_KINDS = {
	cancelled: true,
	done: true,
	failed: true,
	raise: true,
	rejected: true,
	split: true,
} satisfies Record<Outcome["kind"], true>;

const CONTINUATION_KINDS = { answer: true, check: true, part: true } satisfies Record<Continuation["kind"], true>;

const kinds = (list: readonly string[]): string[] => [...new Set(list)].sort();

function eventful(): OpenFlow {
	const flow = open();
	const { store } = flow;
	store.submit({
		kind: "define",
		boxes: {
			work: { agent: "task:low", brief: "Do {{slice}}", in: { slice: "input.slices[]" }, out: OUT, raises: ["question"] },
			gate: { command: "true", handle: { exit: 1 } },
			solo: { command: "true" },
		},
	});
	store.submit({ kind: "supply", name: "slices", value: ["a", "b", "c"] });
	store.submit({ kind: "run" });
	store.advance();
	store.settle("solo", 1, done("out"));
	store.spawned("work#0", 1, "FlowWork0");
	store.submit({ kind: "tell", keys: ["work"], note: "failing tests on CI", value: { failing: ["a.test.ts"] } });
	store.delivered("work#0", "FlowWork0", [1]);
	store.settle("work#0", 1, done({ n: 0 }));
	store.settle("work#1", 1, { kind: "raise", type: "question", detail: "which?", handoff: HANDOFF });
	store.submit({ kind: "answer", key: "work#1", value: "this" });
	store.advance();
	store.settle("gate", 1, failed("exit"));
	store.settle("work#2", 1, failed("session"));
	store.settle("work#1", 2, { kind: "cancelled" });
	store.submit({ kind: "retry", keys: ["work#2"] });
	store.submit({ kind: "retract", keys: ["work#0"] });
	store.submit({ kind: "run" });
	store.advance();
	store.submit({ kind: "stop", reason: "enough" });
	store.observe(agent("task:low", "low-2", "cheap"));
	store.submit({ kind: "define", boxes: { work: null, gate: null, solo: { command: "false" } }, noEscape: true });
	store.submit({ kind: "retract", keys: Object.keys(store.state.items).filter((key) => key !== "solo") });
	store.submit({ kind: "keep", keys: ["solo"] });
	store.submit({ kind: "run" });
	store.advance();
	return flow;
}

function reshaped(): OpenFlow {
	const flow = splitting();
	flow.store.settle("work#0", 1, split("a1", { nested: ["a2"] }));
	flow.fire();
	for (const key of ["work#0.0", "work#0.1", "work#1"]) flow.store.settle(key, 1, done(key));
	flow.fire();
	flow.store.settle("check#1", 1, rejected("expected 3, got 2"));
	flow.fire();
	return flow;
}

describe("the log on disk", () => {
	test("every action, outcome and continuation a flow writes reads back as written, and a store opened on the file holds the same state", () => {
		const flows = [eventful(), reshaped()];
		for (const [index, flow] of flows.entries()) {
			const file = path.join(dir, `written-${index}`, "nested", "flow.jsonl");
			for (const action of flow.log) appendLog(file, action);
			expect(readLog(file)).toEqual(flow.log);
			expect(new Store(readLog(file), () => {}).state).toEqual(flow.store.state);
		}
		const actions = flows.flatMap((flow) => flow.log);
		expect(kinds(actions.map((action) => action.kind))).toEqual(Object.keys(ACTION_KINDS).sort());
		expect(kinds(actions.flatMap((action) => (action.kind === "settled" ? [action.outcome.kind] : [])))).toEqual(
			Object.keys(OUTCOME_KINDS).sort(),
		);
		expect(
			kinds(actions.flatMap((action) => (action.kind === "fired" && action.continuation !== null ? [action.continuation.kind] : []))),
		).toEqual(Object.keys(CONTINUATION_KINDS).sort());
	});

	test("a last line cut short is dropped; any other line that is not an action fails the read", () => {
		const torn = path.join(dir, "torn.jsonl");
		fs.writeFileSync(torn, `${JSON.stringify({ kind: "started" })}\n{"kind":"sup`);
		expect(readLog(torn)).toEqual([{ kind: "started" }]);

		const foreign = path.join(dir, "foreign.jsonl");
		fs.writeFileSync(foreign, `${JSON.stringify({ kind: "settled", key: "a", attempt: 1 })}\n${JSON.stringify({ kind: "started" })}\n`);
		expect(() => readLog(foreign)).toThrow("line 1 is not a flow action");
	});
});

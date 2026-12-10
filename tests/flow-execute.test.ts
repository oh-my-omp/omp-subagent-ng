import { afterEach, describe, expect, test } from "bun:test";
import { jsonOf, type Result } from "../extensions/flow/defs.ts";
import { requestOf } from "../extensions/flow/index.ts";
import { expectOpenedStoresFold, OUT, open, SCOUT } from "./flow-harness.ts";

afterEach(expectOpenedStoresFold);

const problemsOf = (result: Result<unknown>): readonly string[] => (result.ok ? [] : result.problems);

describe("flow parameters as JSON values or JSON text", () => {
	test("execute turns native boxes and inputs into define, one supply per input, then run", () => {
		const parsed = requestOf({ op: "execute", boxes: { scout: SCOUT }, inputs: { issue: "#1", n: { a: [1] } }, noEscape: true });
		expect(parsed.ok && parsed.value).toEqual({
			kind: "execute",
			steps: [
				{ label: "define", command: { kind: "define", boxes: { scout: SCOUT }, noEscape: true } },
				{ label: "supply issue", command: { kind: "supply", name: "issue", value: "#1" } },
				{ label: "supply n", command: { kind: "supply", name: "n", value: { a: [1] } } },
				{ label: "run", command: { kind: "run" } },
			],
		});
	});

	test("JSON text stays accepted for boxes, inputs and value", () => {
		const define = requestOf({ op: "define", boxes: JSON.stringify({ scout: SCOUT }) });
		expect(define.ok && define.value).toEqual({ kind: "command", command: { kind: "define", boxes: { scout: SCOUT } } });
		const execute = requestOf({ op: "execute", boxes: "{}", inputs: '{"issue":"#1"}' });
		expect(execute.ok && execute.value.kind === "execute" && execute.value.steps[1]).toEqual({
			label: "supply issue",
			command: { kind: "supply", name: "issue", value: "#1" },
		});
		const supply = requestOf({ op: "supply", name: "issue", value: '"#1"' });
		expect(supply.ok && supply.value).toEqual({ kind: "command", command: { kind: "supply", name: "issue", value: "#1" } });
	});

	test("a native value is taken as it is, a string value is read as JSON text", () => {
		const native = requestOf({ op: "answer", keys: ["work#0"], value: { ruling: "keep", n: 2 } });
		expect(native.ok && native.value).toEqual({
			kind: "command",
			command: { kind: "answer", key: "work#0", value: { ruling: "keep", n: 2 } },
		});
		expect(problemsOf(requestOf({ op: "supply", name: "issue", value: "#12" }))[0]).toStartWith("`value`: not JSON");
	});

	test("refuses misplaced fields, non-object boxes or inputs, and values that are not JSON", () => {
		expect(problemsOf(requestOf({ op: "define", boxes: {}, inputs: {} }))).toEqual(["`inputs` does not belong to `define`"]);
		expect(problemsOf(requestOf({ op: "execute" }))).toEqual(["`execute` needs `boxes`"]);
		expect(problemsOf(requestOf({ op: "execute", boxes: "[1]", inputs: "3" }))).toEqual([
			"`boxes` is a JSON object of box names to boxes",
			"`inputs` is a JSON object of input names to values",
		]);
		expect(problemsOf(requestOf({ op: "execute", boxes: { gate: { command: "true", limit: Number.NaN } } }))).toEqual([
			"`boxes`: $.gate.limit: NaN is not a JSON number",
		]);
	});

	test("jsonOf rejects values a JSON document cannot hold", () => {
		expect(jsonOf({ when: new Date(0), skip: undefined }).ok).toBe(false);
		expect(jsonOf([null, true, "x", 1.5, { a: [] }])).toEqual({ ok: true, value: [null, true, "x", 1.5, { a: [] }] });
	});
});

describe("Store.submitAll", () => {
	test("applies every step when all are accepted", () => {
		const flow = open();
		const verdict = flow.store.submitAll([
			{ label: "define", command: { kind: "define", boxes: { scout: SCOUT } } },
			{ label: "supply issue", command: { kind: "supply", name: "issue", value: "#1" } },
			{ label: "run", command: { kind: "run" } },
		]);
		expect(verdict.accepted).toBe(true);
		expect(flow.store.state.mode.kind).toBe("running");
		expect(flow.fire()).toEqual(["scout@1"]);
	});

	test("a refused later step applies nothing and names its step", () => {
		const flow = open();
		const before = flow.store.state;
		const logged = flow.log.length;
		const verdict = flow.store.submitAll([
			{
				label: "define",
				command: {
					kind: "define",
					boxes: { scout: SCOUT, work: { agent: "task:low", brief: "{{x}}", in: { x: "input.x" }, out: OUT } },
					noEscape: true,
				},
			},
			{ label: "supply issue", command: { kind: "supply", name: "issue", value: "#1" } },
			{ label: "run", command: { kind: "run" } },
		]);
		expect(verdict.accepted).toBe(false);
		expect(verdict.refusals).toEqual([
			"run: input.x: not supplied; with noEscape the flow starts only once every input it needs has a value",
		]);
		expect(flow.store.state).toBe(before);
		expect(flow.log).toHaveLength(logged);
	});
});

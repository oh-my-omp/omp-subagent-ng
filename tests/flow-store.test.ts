import { afterEach, describe, expect, test } from "bun:test";
import type { Json } from "../extensions/flow/defs.ts";
import { type Firing, lookup } from "../extensions/flow/plan.ts";
import type { Action } from "../extensions/flow/state.ts";
import { moves, Store } from "../extensions/flow/store.ts";
import {
	agent,
	done,
	expectOpenedStoresFold,
	failed,
	foldMismatch,
	GATE,
	HANDOFF,
	OUT,
	open,
	rejected,
	SCOUT,
	SPLITTING,
	split,
	splitting,
	WORK,
} from "./flow-harness.ts";

afterEach(expectOpenedStoresFold);

function fanned() {
	const flow = open();
	flow.store.submit({ kind: "define", boxes: { scout: SCOUT, work: WORK, gate: GATE } });
	flow.store.submit({ kind: "supply", name: "issue", value: "#1" });
	flow.store.submit({ kind: "run" });
	flow.fire();
	flow.store.settle("scout", 1, done({ slices: ["a", "b"] }));
	flow.fire();
	return flow;
}

describe("scheduling", () => {
	test("a box fires once its inputs have values, and one item per element of a `[]` input", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { scout: SCOUT, work: WORK, gate: GATE } });
		flow.store.submit({ kind: "run" });
		expect(flow.fire()).toEqual([]);
		expect(flow.store.survey().needs).toEqual(["issue"]);

		flow.store.submit({ kind: "supply", name: "issue", value: "#1" });
		flow.store.submit({ kind: "run" });
		expect(flow.fire()).toEqual(["scout@1"]);
		flow.store.settle("scout", 1, done({ slices: ["a", "b"] }));
		const firings = flow.store.advance();
		expect(firings.map((firing) => [firing.key, firing.inputs.slice])).toEqual([
			["work#0", "a"],
			["work#1", "b"],
		]);

		flow.store.settle("work#0", 1, done({ n: 0 }));
		expect(flow.fire()).toEqual([]);
		flow.store.settle("work#1", 1, done({ n: 1 }));
		const gate = flow.store.advance();
		expect(gate.map((firing) => [firing.key, firing.inputs.results])).toEqual([["gate", [{ n: 0 }, { n: 1 }]]]);
		flow.store.settle("gate", 1, done("ok"));
		flow.fire();
		expect(flow.store.state.mode.kind).toBe("idle");
		expect(flow.store.everything()[0]).toStartWith("flow complete");
	});

	test("`limit` bounds how many items of a box are in flight", () => {
		const flow = open();
		flow.store.submit({
			kind: "define",
			boxes: { work: { agent: "task:low", brief: "Do {{slice}}", in: { slice: "input.slices[]" }, out: OUT, limit: 1 } },
		});
		flow.store.submit({ kind: "supply", name: "slices", value: ["a", "b", "c"] });
		flow.store.submit({ kind: "run" });
		expect(flow.fire()).toEqual(["work#0@1"]);
		expect(flow.fire()).toEqual([]);
		flow.store.settle("work#0", 1, done(1));
		expect(flow.fire()).toEqual(["work#1@1"]);
	});

	test("the state is the fold of the log: a store that moves without logging the action is caught", () => {
		const log: Action[] = [];
		const store = new Store(log, (action) => {
			if (action.kind !== "settled") log.push(action);
		});
		store.observe({ ...agent("task:low", "low-1", "cheap"), ...agent("task:mid", "mid-1", "middle") });
		store.submit({ kind: "define", boxes: { scout: SCOUT, work: WORK, gate: GATE } });
		store.submit({ kind: "supply", name: "issue", value: "#1" });
		store.submit({ kind: "run" });
		expect(foldMismatch(store, log)).toEqual([]);
		store.advance();
		store.settle("scout", 1, done({ slices: ["a", "b"] }));
		expect(foldMismatch(store, log)).toEqual(["replay(log)", "new Store(log).state", "new Store(log).everything()"]);
	});

	test("after a restart no session of the earlier process is alive: running items end cancelled and fire again on resume", () => {
		const flow = fanned();
		const next = open(flow.log);
		next.store.recover();
		expect(next.store.state.mode.kind).toBe("stopped");
		expect(next.store.submit({ kind: "run" }).accepted).toBe(true);
		expect(next.fire()).toEqual(["work#0@2", "work#1@2"]);
	});
});

describe("sessions of one item", () => {
	test("a new session of an item is told which session of that item last ended by yielding; failed ones hand it nothing", () => {
		const flow = open();
		flow.store.submit({
			kind: "define",
			boxes: { work: { agent: "task:low", brief: "x", out: OUT, raises: ["question"], handle: { session: 1, spawn: 1 } } },
		});
		flow.store.submit({ kind: "run" });
		expect(flow.store.advance().map((firing) => firing.earlier)).toEqual([undefined]);

		flow.store.spawned("work", 1, "A");
		flow.store.settle("work", 1, failed("session"));
		expect(flow.store.advance().map((firing) => firing.earlier)).toEqual([undefined]);

		flow.store.spawned("work", 2, "B");
		flow.store.settle("work", 2, { kind: "raise", type: "question", detail: "?", handoff: HANDOFF });
		flow.store.submit({ kind: "answer", key: "work", value: "yes" });
		expect(flow.store.advance().map((firing) => firing.earlier)).toEqual(["B"]);

		flow.store.spawned("work", 3, "C");
		flow.store.settle("work", 3, failed("spawn"));
		expect(flow.store.advance().map((firing) => firing.earlier)).toEqual(["B"]);
	});

	test("a part that failed is forked again from the splitting session, not from its own failed one", () => {
		const flow = splitting();
		flow.store.spawned("work#0", 1, "S");
		flow.store.settle("work#0", 1, split("a1", "a2"));
		expect(flow.store.advance().map((firing) => [firing.key, firing.earlier])).toEqual([
			["work#0.0", "S"],
			["work#0.1", "S"],
		]);
		flow.store.spawned("work#0.0", 1, "P");
		flow.store.settle("work#0.0", 1, failed("session"));
		flow.store.submit({ kind: "retry", keys: ["work#0.0"] });
		flow.store.submit({ kind: "run" });
		expect(flow.store.advance().find((firing) => firing.key === "work#0.0")).toMatchObject({
			attempt: 2,
			earlier: "S",
			continuation: { kind: "part", part: 0, of: 2 },
		});
	});

	test("an item produced again after a retract starts from nothing", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { work: { agent: "task:low", brief: "x", out: OUT } } });
		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.spawned("work", 1, "A");
		flow.store.settle("work", 1, failed("session"));
		flow.store.submit({ kind: "retract", keys: ["work"] });
		flow.store.submit({ kind: "run" });
		expect(flow.store.advance().map((firing) => [firing.attempt, firing.earlier])).toEqual([[1, undefined]]);
	});
});

describe("runtime exceptions", () => {
	test("one the box does not handle stops the whole flow, and sessions still running are no longer waited for", () => {
		const flow = fanned();
		flow.store.settle("work#1", 1, failed("timeout"));
		expect(flow.store.state.mode).toEqual({
			kind: "stopped",
			cause: { kind: "exception", key: "work#1", name: "timeout", reason: "timeout happened" },
		});
		expect(flow.fire()).toEqual([]);
		expect(flow.store.orphans([{ key: "work#0", attempt: 1 }])).toEqual([{ key: "work#0", attempt: 1 }]);
	});

	test("a stopped flow resumes only after the exception is handled", () => {
		const flow = fanned();
		flow.store.settle("work#1", 1, failed("timeout"));
		flow.store.settle("work#0", 1, { kind: "cancelled" });

		const refused = flow.store.submit({ kind: "run" });
		expect(refused.accepted).toBe(false);
		expect(refused.refusals.join("\n")).toContain("work#1: failed with `timeout`");
		expect(flow.store.state.mode.kind).toBe("stopped");

		expect(flow.store.submit({ kind: "retry", keys: ["work#1"] }).accepted).toBe(true);
		expect(flow.store.submit({ kind: "run" }).accepted).toBe(true);
		expect(flow.fire()).toEqual(["work#0@2", "work#1@2"]);
	});

	test("replacing the failed box's definition handles the exception; values of other boxes stand", () => {
		const flow = fanned();
		flow.store.settle("work#0", 1, done({ n: 0 }));
		flow.store.settle("work#1", 1, failed("timeout"));
		flow.store.submit({
			kind: "define",
			boxes: { work: { agent: "task:mid", brief: "Do {{slice}}", in: { slice: "scout.slices[]" }, out: OUT } },
		});

		const refused = flow.store.submit({ kind: "run" });
		expect(refused.refusals).toHaveLength(1);
		expect(refused.refusals[0]).toStartWith("work#0: produced under an earlier definition");
		expect(flow.store.survey().stale).toEqual(["work#0"]);

		flow.store.submit({ kind: "keep", keys: ["work#0"] });
		expect(flow.store.submit({ kind: "run" }).accepted).toBe(true);
		expect(flow.fire()).toEqual(["work#1@2"]);
		expect(flow.store.state.items.scout?.attempt).toBe(1);
	});

	test("a named exception the box handles fires the item again as many times as declared, each name counted on its own", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { gate: { command: "true", handle: { exit: 1, timeout: 1 } } } });
		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.settle("gate", 1, failed("exit"));
		flow.fire();
		flow.store.settle("gate", 2, failed("timeout"));
		expect(flow.store.state.mode.kind).toBe("running");
		expect(flow.fire()).toEqual(["gate@3"]);
		flow.store.settle("gate", 3, failed("timeout"));
		expect(flow.store.state.mode).toMatchObject({ kind: "stopped", cause: { name: "timeout" } });
	});

	test("retracting one item of a fanned box removes only what was computed from that item, through every level", () => {
		const flow = open();
		flow.store.submit({
			kind: "define",
			boxes: {
				a: { agent: "task:low", brief: "{{v}}", in: { v: "input.list[]" }, out: OUT },
				b: { agent: "task:low", brief: "{{v}}", in: { v: "a[]" }, out: OUT },
				c: { command: "c {{v}}", in: { v: "b[]" } },
				all: { command: "all {{v}}", in: { v: "b" } },
			},
		});
		flow.store.submit({ kind: "supply", name: "list", value: [1, 2] });
		flow.store.submit({ kind: "run" });
		for (const box of ["a", "b", "c"]) {
			flow.fire();
			flow.store.settle(`${box}#0`, 1, done(0));
			flow.store.settle(`${box}#1`, 1, done(1));
		}
		flow.fire();
		flow.store.settle("all", 1, done("both"));
		flow.store.submit({ kind: "retract", keys: ["a#1"] });
		expect(Object.keys(flow.store.state.items).sort()).toEqual(["a#0", "b#0", "c#0"]);
	});

	test("a session that outlived its item reports to nothing", () => {
		const flow = fanned();
		flow.store.submit({ kind: "retract", keys: ["work#0"] });
		const before = flow.store.state;
		flow.store.settle("work#0", 1, done({ n: 0 }));
		expect(flow.store.state).toEqual(before);
	});
});

describe("definitions and values", () => {
	test("a definition with problems is refused whole and names every problem", () => {
		const flow = open();
		const verdict = flow.store.submit({
			kind: "define",
			boxes: { ok: GATE, bad: { agent: "task:low", brief: "{{nope}}", prepare: "install {{gone}}", out: OUT, raises: "q", typo: 1 } },
		});
		expect(verdict.accepted).toBe(false);
		expect(verdict.refusals).toEqual([
			"bad: unknown field `typo`",
			"bad: `{{nope}}` names no input of this box",
			"bad: `{{gone}}` names no input of this box",
			"bad: `raises` is an array of names",
		]);
		expect(flow.log.filter((action) => action.kind === "defined")).toEqual([]);
	});

	test("a reference to a box that does not exist keeps the flow from starting; nothing fires", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { work: WORK } });
		const verdict = flow.store.submit({ kind: "run" });
		expect(verdict.refusals).toEqual(["work: in.slice → no box `scout`"]);
		expect(flow.fire()).toEqual([]);
	});

	test("boxes that need each other's results are refused as a cycle", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { a: { command: "a {{x}}", in: { x: "b" } }, b: { command: "b {{x}}", in: { x: "a" } } } });
		expect(flow.store.submit({ kind: "run" }).refusals).toEqual(["cycle: a → b → a"]);
	});

	test("a value produced under an earlier definition of the agent itself is stale, though the box did not change", () => {
		const flow = fanned();
		flow.store.settle("work#0", 1, done(0));
		flow.store.settle("work#1", 1, done(1));
		flow.fire();
		flow.store.observe(agent("task:low", "low-2", "cheap"));
		expect(flow.store.survey().stale).toEqual(["scout", "work#0", "work#1"]);
		expect(flow.store.everything().join("\n")).toContain("work#0: done in session 1 · stale: produced under definition");
	});

	test("a box runs its agent's definition under another agent's model setting; a change of either makes its values stale", () => {
		const flow = open();
		flow.store.observe(agent("worker", "prompt-1", "own"));
		flow.store.submit({
			kind: "define",
			boxes: { a: { agent: "worker", model: "task:low", brief: "x", out: OUT }, b: { agent: "worker", brief: "x", out: OUT } },
		});
		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.settle("a", 1, done(1));
		flow.store.settle("b", 1, done(1));
		flow.fire();

		flow.store.observe(agent("task:low", "low-1", "cheaper"));
		expect(flow.store.survey().stale).toEqual(["a"]);
		flow.store.submit({ kind: "keep", keys: ["a"] });
		flow.store.observe(agent("worker", "prompt-1", "own-2"));
		expect(flow.store.survey().stale).toEqual(["b"]);
		flow.store.observe(agent("worker", "prompt-2", "own-2"));
		expect(flow.store.survey().stale).toEqual(["a", "b"]);
	});

	test("a box whose `model` names an agent that does not exist keeps the flow from starting", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { a: { agent: "task:low", model: "nobody", brief: "x", out: OUT } } });
		expect(flow.store.submit({ kind: "run" }).refusals).toEqual(["a: agent `nobody` has no model setting to use"]);
	});

	test("a box naming an agent that does not exist keeps the flow from starting", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { scout: { agent: "nobody", brief: "x", out: OUT } } });
		expect(flow.store.submit({ kind: "run" }).refusals).toEqual([
			"scout: there is no agent named `nobody`",
			"scout: agent `nobody` has no model setting to use",
		]);
	});

	test("an item of a box that was dropped is illegal until retracted", () => {
		const flow = fanned();
		flow.store.settle("work#0", 1, done(0));
		flow.store.settle("work#1", 1, done(1));
		flow.fire();
		flow.store.settle("gate", 1, done("ok"));
		flow.fire();
		flow.store.submit({ kind: "define", boxes: { gate: null } });
		expect(flow.store.survey().illegal).toEqual(["gate"]);
		expect(flow.store.submit({ kind: "run" }).accepted).toBe(false);
		flow.store.submit({ kind: "retract", keys: ["gate"] });
		expect(flow.store.submit({ kind: "run" }).accepted).toBe(true);
	});

	test("supplying an input again removes everything computed from it, and only that", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { scout: SCOUT, work: WORK, other: { command: "date" } } });
		flow.store.submit({ kind: "supply", name: "issue", value: "#1" });
		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.settle("scout", 1, done({ slices: ["a"] }));
		flow.store.settle("other", 1, done("today"));
		flow.fire();
		flow.store.settle("work#0", 1, done(0));

		flow.store.submit({ kind: "supply", name: "issue", value: "#2" });
		expect(Object.keys(flow.store.state.items)).toEqual(["other"]);
	});

	test("submitting an unchanged definition or value again changes nothing", () => {
		const flow = fanned();
		const length = flow.log.length;
		flow.store.submit({ kind: "define", boxes: { scout: SCOUT, work: WORK, gate: GATE } });
		flow.store.submit({ kind: "supply", name: "issue", value: "#1" });
		expect(flow.log).toHaveLength(length);
	});

	test("a verdict reports what changed since the last one, not the whole state", () => {
		const flow = open();
		const first = flow.store.submit({ kind: "define", boxes: { scout: SCOUT } });
		expect(first.lines.filter((line) => line.startsWith("+ "))).toEqual([expect.stringMatching(/^\+ box scout: definition /)]);
		const second = flow.store.submit({ kind: "supply", name: "issue", value: "#1" });
		expect(second.lines.filter((line) => /^[+~-] /.test(line))).toEqual(["+ input.issue: supplied (4 characters of JSON)"]);
		expect(flow.store.changes().filter((line) => /^[+~-] /.test(line))).toEqual([]);
	});
});

describe("what follows from the definitions and the state", () => {
	test("the moves open to the caller change with the state, and `run` is offered only when it would be accepted and start something", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { scout: SCOUT, work: WORK, gate: GATE } });
		expect(moves(flow.store.state)).toEqual(["supply issue"]);

		flow.store.submit({ kind: "supply", name: "issue", value: "#1" });
		expect(moves(flow.store.state)).toEqual(["run"]);

		flow.store.submit({ kind: "run" });
		flow.fire();
		expect(moves(flow.store.state)).toEqual(["stop"]);

		flow.store.settle("scout", 1, failed("session"));
		expect(moves(flow.store.state)).toEqual(["retry or retract scout, or define scout again"]);

		flow.store.submit({ kind: "retry", keys: ["scout"] });
		expect(moves(flow.store.state)).toEqual(["run"]);

		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.settle("scout", 2, done({ slices: [] }));
		flow.fire();
		flow.store.settle("gate", 1, done("ok"));
		flow.fire();
		expect(moves(flow.store.state)).toEqual([]);
	});

	test("the full report shows the graph the references imply, including who answers a raise", () => {
		const flow = open();
		flow.store.submit({
			kind: "define",
			boxes: {
				work: { agent: "task:low", brief: "Do {{slice}}", in: { slice: "input.slices[]" }, out: OUT, raises: ["question", "blocked"] },
				answer: { agent: "task:mid", brief: "Answer {{raise}}", in: { raise: "work!question" }, out: OUT },
				gate: { command: "check {{results}}", in: { results: "work" }, handle: { exit: 2 } },
			},
		});
		expect(flow.store.everything().filter((line) => line.startsWith("wire "))).toEqual([
			"wire answer ← work!question",
			"wire gate ← work · fires again on exit ×2",
			"wire work ← input.slices[] · raises question → answer · raises blocked → an answer from outside",
		]);
	});
});

describe("checks", () => {
	const CHECKED: Json = { agent: "task:low", brief: "Do {{slice}}", in: { slice: "input.slices[]" }, out: OUT, bound: 2 };
	const CHECK: Json = { command: "check {{work}}", in: { work: "work[]" }, checks: "work" };
	const AFTER: Json = { command: "sum {{checks}}", in: { checks: "check" } };

	function checking(boxes: Readonly<Record<string, Json>> = { work: CHECKED, check: CHECK, after: AFTER }) {
		const flow = open();
		flow.store.submit({ kind: "define", boxes });
		flow.store.submit({ kind: "supply", name: "slices", value: ["a", "b"] });
		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.settle("work#0", 1, done(0));
		flow.store.settle("work#1", 1, done(1));
		flow.fire();
		return flow;
	}

	test("a check that rejects reopens the item it checks, which continues in a new session with the output", () => {
		const flow = checking();
		flow.store.settle("check#0", 1, done("ok"));
		flow.store.settle("check#1", 1, rejected("expected 3, got 2"));
		expect(flow.store.state.mode.kind).toBe("running");

		const again = flow.store.advance();
		expect(again.map((firing) => [firing.key, firing.attempt, firing.inputs.slice])).toEqual([["work#1", 2, "b"]]);
		expect(again[0]?.continuation).toEqual({
			kind: "check",
			check: "check",
			output: "expected 3, got 2",
			snapshot: { work: 1 },
			previous: HANDOFF,
		});
	});

	test("what was computed from the reopened item's result is gone and is produced again from the new one", () => {
		const flow = checking();
		flow.store.settle("check#0", 1, done("ok"));
		flow.store.settle("check#1", 1, rejected("no"));
		expect(Object.keys(flow.store.state.items).sort()).toEqual(["check#0", "work#0", "work#1"]);

		flow.fire();
		expect(flow.store.survey().waiting).toEqual(["after", "check"]);
		flow.store.settle("work#1", 2, done(2));
		expect(flow.fire()).toEqual(["check#1@1"]);
		flow.store.settle("check#1", 1, done("ok"));
		const after = flow.store.advance();
		expect(after.map((firing) => [firing.key, firing.inputs.checks])).toEqual([["after", ["ok", "ok"]]]);
	});

	test("reopenings count towards the checked box's `bound`; a rejection of the last allowed session raises `bound_exceeded`", () => {
		const flow = checking();
		flow.store.settle("check#1", 1, rejected("no"));
		flow.fire();
		flow.store.settle("work#1", 2, done(2));
		flow.fire();
		flow.store.settle("check#1", 1, rejected("still no"));
		expect(flow.store.state.mode).toMatchObject({ kind: "stopped", cause: { kind: "exception", key: "check#1", name: "bound_exceeded" } });
		expect(flow.store.state.items["work#1"]?.phase.kind).toBe("done");
		const phase = flow.store.state.items["check#1"]?.phase;
		expect(phase?.kind).toBe("failed");
		expect(phase?.kind === "failed" ? phase.reason : "").toContain("still no");
	});

	test("a check that could not run raises `exit` like any command: `handle.exit` runs it again, and nothing is reopened", () => {
		const flow = checking({ work: CHECKED, check: { ...(CHECK as object), handle: { exit: 1 } } });
		flow.store.settle("check#1", 1, failed("exit"));
		expect(flow.fire()).toEqual(["check#1@2"]);
		flow.store.settle("check#1", 2, failed("exit"));
		expect(flow.store.state.mode).toMatchObject({ kind: "stopped", cause: { kind: "exception", key: "check#1", name: "exit" } });
		expect(flow.store.state.items["work#1"]?.phase).toMatchObject({ kind: "done", value: 1 });
	});

	test("`rejects` belongs to a check and holds exit codes from 1 to 125", () => {
		const flow = open();
		const refusals = (check: Json): readonly string[] => flow.store.submit({ kind: "define", boxes: { work: CHECKED, check } }).refusals;
		expect(refusals({ command: "build", rejects: [1] })).toEqual(["check: `rejects` belongs to a box that `checks` another"]);
		expect(refusals({ ...(CHECK as object), rejects: [0] })).toEqual(["check: `rejects` is a non-empty array of exit codes from 1 to 125"]);
		expect(refusals({ ...(CHECK as object), rejects: [] })).toEqual(["check: `rejects` is a non-empty array of exit codes from 1 to 125"]);
	});

	test("a check of a box with one item reopens that item", () => {
		const flow = open();
		flow.store.submit({
			kind: "define",
			boxes: {
				work: { agent: "task:low", brief: "Do {{issue}}", in: { issue: "input.issue" }, out: OUT },
				check: { command: "check {{files}}", in: { files: "work.files" }, checks: "work" },
			},
		});
		flow.store.submit({ kind: "supply", name: "issue", value: "#1" });
		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.settle("work", 1, done({ files: ["a"] }));
		flow.fire();
		flow.store.settle("check", 1, rejected("no"));
		expect(flow.fire()).toEqual(["work@2"]);
	});

	test("a check that could not say which item to reopen is a definition problem", () => {
		const flow = open();
		const problems = (check: Json, work: Json = CHECKED): readonly string[] => {
			flow.store.submit({ kind: "define", boxes: { work, check } });
			return flow.store.survey().problems;
		};
		expect(problems({ command: "check {{work}}", in: { work: "work" }, checks: "work" })).toEqual([
			"check: `work` has many items; take `work[]` as an input so that each item is checked on its own",
		]);
		expect(problems({ command: "check", checks: "work" })).toEqual(["check: checks `work` but takes no input from it"]);
		expect(problems({ command: "check {{work}}", in: { work: "work[]" }, checks: "gone" })).toEqual(["check: checks → no box `gone`"]);
		expect(problems(CHECK, { command: "build" })).toEqual(["check: checks → `work` is a command box; only an agent box can be reopened"]);
		expect(problems(CHECK)).toEqual([]);
	});

	test("the full report says which item a check's rejection reopens", () => {
		const flow = checking();
		expect(flow.store.everything()).toContain("wire check ← work[] · exit 1 reopens work");
		flow.store.changes();
		flow.store.settle("check#1", 1, rejected("expected 3,\n got 2"));
		expect(flow.store.changes()).toContain("~ work#1: reopened after session 1 by check `check`: expected 3, got 2");
	});
});

describe("exceptions raised by a session", () => {
	const ASK: Json = { agent: "task:low", brief: "Do {{slice}}", in: { slice: "input.slices[]" }, out: OUT, raises: ["question"] };
	const ANSWER: Json = { agent: "task:mid", brief: "Answer {{raise}}", in: { raise: "work!question" }, out: OUT };

	function raising(boxes: Readonly<Record<string, Json>> = { work: ASK, answer: ANSWER }) {
		const flow = open();
		flow.store.submit({ kind: "define", boxes });
		flow.store.submit({ kind: "supply", name: "slices", value: ["a", "b"] });
		flow.store.submit({ kind: "run" });
		flow.fire();
		return flow;
	}

	test("a raise wired to a box fires that box with the raise, and its result continues the item in a new session", () => {
		const flow = raising();
		flow.store.settle("work#0", 1, done(0));
		flow.store.settle("work#1", 1, { kind: "raise", type: "question", detail: "which one?", handoff: HANDOFF });
		expect(flow.store.state.mode.kind).toBe("running");

		const handler = flow.store.advance();
		expect(handler.map((firing) => firing.key)).toEqual(["answer<work#1@1>"]);
		expect(handler[0]?.inputs.raise).toEqual({ item: "work#1", type: "question", detail: "which one?", handoff: HANDOFF });

		flow.store.settle("answer<work#1@1>", 1, done("the second"));
		const continued = flow.store.advance();
		expect(continued.map((firing) => [firing.key, firing.attempt, firing.inputs.slice])).toEqual([["work#1", 2, "b"]]);
		expect(continued[0]?.continuation).toEqual({ kind: "answer", answer: "the second", previous: HANDOFF });
	});

	test("a raise nothing is wired to waits for an answer from outside while the rest goes on", () => {
		const flow = raising({ work: ASK });
		flow.store.settle("work#1", 1, { kind: "raise", type: "question", detail: "which one?", handoff: HANDOFF });
		expect(flow.fire()).toEqual([]);
		expect(flow.store.survey().raised.map((raise) => raise.key)).toEqual(["work#1"]);

		expect(flow.store.submit({ kind: "answer", key: "work#0", value: "x" }).accepted).toBe(false);
		flow.store.submit({ kind: "answer", key: "work#1", value: "the first" });
		expect(flow.store.advance().map((firing) => [firing.key, firing.attempt, firing.continuation])).toEqual([
			["work#1", 2, { kind: "answer", answer: "the first", previous: HANDOFF }],
		]);
	});

	test("only answered raises count towards `bound`, failed sessions do not; a raise in the last allowed session is `bound_exceeded`", () => {
		const flow = raising({
			work: {
				agent: "task:low",
				brief: "Do {{slice}}",
				in: { slice: "input.slices[]" },
				out: OUT,
				raises: ["question"],
				bound: 2,
				handle: { spawn: 2 },
			},
		});
		flow.store.settle("work#0", 1, failed("spawn"));
		flow.fire();
		flow.store.settle("work#0", 2, failed("spawn"));
		flow.fire();
		flow.store.settle("work#0", 3, { kind: "raise", type: "question", detail: "which?", handoff: HANDOFF });
		expect(flow.store.state.items["work#0"]?.phase.kind).toBe("raised");

		flow.store.submit({ kind: "answer", key: "work#0", value: "this" });
		flow.fire();
		flow.store.settle("work#0", 4, { kind: "raise", type: "question", detail: "and now?", handoff: HANDOFF });
		expect(flow.store.state.mode).toMatchObject({ kind: "stopped", cause: { key: "work#0", name: "bound_exceeded" } });
	});

	test("an input wired to a type the box does not raise is a definition problem", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { work: { command: "true" }, answer: ANSWER } });
		expect(flow.store.submit({ kind: "run" }).refusals).toEqual(["answer: in.raise → `work` does not raise `question`"]);
	});

	test("two boxes answering the same raise are a definition problem", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { work: ASK, answer: ANSWER, second: ANSWER } });
		expect(flow.store.submit({ kind: "run" }).refusals).toEqual(["work!question: answered by more than one box (answer, second)"]);
	});
});

describe("zipping several `[]` inputs", () => {
	const A: Json = { agent: "task:low", brief: "A {{x}}", in: { x: "input.xs[]" }, out: OUT };
	const B: Json = { agent: "task:low", brief: "B {{y}}", in: { y: "input.ys[]" }, out: OUT };
	const BOTH: Json = { command: "both {{a}} {{b}}", in: { a: "a[]", b: "b[]" } };

	function zipping(xs: Json, ys: Json) {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { a: A, b: B, both: BOTH } });
		flow.store.submit({ kind: "supply", name: "xs", value: xs });
		flow.store.submit({ kind: "supply", name: "ys", value: ys });
		flow.store.submit({ kind: "run" });
		flow.fire();
		return flow;
	}

	test("a raise port stays alone: two ports, or a port beside a `[]`, are refused", () => {
		const flow = open();
		const ask: Json = { ...(A as object), raises: ["q", "r"] };
		const refusals = (inputs: Json) =>
			flow.store.submit({ kind: "define", boxes: { a: ask, h: { agent: "task:low", brief: "h", in: inputs, out: OUT } } }).refusals;
		expect(refusals({ q: "a!q", r: "a!r" })).toEqual(["h: at most one input may be a raise port"]);
		expect(refusals({ q: "a!q", x: "a[]" })).toEqual(["h: a raise port takes no `[]` input beside it"]);
	});

	test("items pair the values at the same leaf path, one item per path every input has", () => {
		const flow = zipping(["x0", "x1"], ["y0", "y1"]);
		for (const key of ["a#0", "a#1", "b#0", "b#1"]) flow.store.settle(key, 1, done(key));
		expect(flow.store.advance().map((firing) => [firing.key, firing.inputs])).toEqual([
			["both#0", { a: "a#0", b: "b#0" }],
			["both#1", { a: "a#1", b: "b#1" }],
		]);
	});

	test("a path only some inputs reach is reported unpaired, and the flow is never complete", () => {
		const flow = zipping(["x0", "x1"], ["y0", "y1", "y2"]);
		for (const key of ["a#0", "a#1", "b#0", "b#1", "b#2"]) flow.store.settle(key, 1, done(key));
		expect(flow.fire()).toEqual(["both#0@1", "both#1@1"]);
		flow.store.settle("both#0", 1, done("ok"));
		flow.store.settle("both#1", 1, done("ok"));
		flow.fire();
		expect(flow.store.survey().unpaired).toEqual([{ key: "both#2", missing: ["a"] }]);
		const status = flow.store.everything();
		expect(status[0]).toStartWith("flow not running");
		expect(status).toContain("unpaired: both#2 (nothing at this path from a)");
	});

	test("retracting one upstream item removes only the zipped item at the same path", () => {
		const flow = zipping(["x0", "x1"], ["y0", "y1"]);
		for (const key of ["a#0", "a#1", "b#0", "b#1"]) flow.store.settle(key, 1, done(key));
		flow.fire();
		flow.store.settle("both#0", 1, done("ok"));
		flow.store.settle("both#1", 1, done("ok"));
		flow.store.submit({ kind: "retract", keys: ["a#1"] });
		expect(Object.keys(flow.store.state.items).sort()).toEqual(["a#0", "b#0", "b#1", "both#0"]);
	});
});

describe("reading the items of a box with many items", () => {
	const SCOUTS: Json = { agent: "task:low", brief: "Slice {{pkg}}", in: { pkg: "input.packages[]" }, out: OUT };
	const WORKS: Json = {
		agent: "task:low",
		brief: "Do {{slice}} in {{pkg}}",
		in: { slice: "scout.slices[]", pkg: "input.packages[]" },
		out: OUT,
	};
	const FILES: Json = { command: "files {{files}}", in: { files: "work.files" } };
	const inputsOf = (firings: readonly Firing[]) => firings.map((firing) => [firing.key, firing.inputs]);

	function nested() {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { scout: SCOUTS, work: WORKS, files: FILES } });
		flow.store.submit({ kind: "supply", name: "packages", value: ["p0", "p1", "p2"] });
		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.settle("scout#0", 1, done({ slices: ["a", "b"] }));
		flow.store.settle("scout#1", 1, done({ slices: ["c"] }));
		flow.store.settle("scout#2", 1, done({ slices: [] }));
		return flow;
	}

	function worked() {
		const flow = nested();
		flow.fire();
		for (const [key, file] of [
			["work#0.0", "x"],
			["work#0.1", "y"],
			["work#1.0", "z"],
		] as const)
			flow.store.settle(key, 1, done({ files: [file] }));
		return flow;
	}

	test("`<box>.<field>[]` fans out the array of every item, each element under its item's path, paired with what sits at a shorter path", () => {
		const flow = nested();
		expect(inputsOf(flow.store.advance())).toEqual([
			["work#0.0", { slice: "a", pkg: "p0" }],
			["work#0.1", { slice: "b", pkg: "p0" }],
			["work#1.0", { slice: "c", pkg: "p1" }],
		]);
		expect(flow.store.survey().unpaired).toEqual([]);
	});

	test("`<box>.<field>` of a box with many items is that field of every item; an item with an empty array leaves nothing to do, and the flow completes", () => {
		const flow = worked();
		expect(inputsOf(flow.store.advance())).toEqual([["files", { files: [["x"], ["y"], ["z"]] }]]);
		flow.store.settle("files", 1, done("ok"));
		flow.fire();
		expect(flow.store.everything()[0]).toStartWith("flow complete");
	});

	test("retracting one item removes only what was fanned out of it, and what read the whole box", () => {
		const flow = worked();
		flow.fire();
		flow.store.settle("files", 1, done("ok"));
		flow.store.submit({ kind: "retract", keys: ["scout#1"] });
		expect(Object.keys(flow.store.state.items).sort()).toEqual(["scout#0", "scout#2", "work#0.0", "work#0.1"]);
		expect(flow.fire()).toEqual(["scout#1@1"]);
	});
});

describe("checks of several boxes", () => {
	const A: Json = { agent: "task:low", brief: "A {{x}}", in: { x: "input.xs[]" }, out: OUT, bound: 2 };
	const B: Json = { agent: "task:low", brief: "B {{x}}", in: { x: "input.xs[]" }, out: OUT, bound: 3 };
	const REVIEW: Json = { command: "review {{a}} {{b}}", in: { a: "a[]", b: "b[]" }, checks: ["a", "b"] };

	function reviewing(review: Json = REVIEW) {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { a: A, b: B, review } });
		flow.store.submit({ kind: "supply", name: "xs", value: ["p", "q"] });
		flow.store.submit({ kind: "run" });
		flow.fire();
		for (const key of ["a#0", "a#1", "b#0", "b#1"]) flow.store.settle(key, 1, done(`${key} v1`));
		flow.fire();
		return flow;
	}

	test("`checks` names one box or several, as a non-empty list of box names; `rejects` is a command's", () => {
		const flow = open();
		const refusals = (boxes: Readonly<Record<string, Json>>) => flow.store.submit({ kind: "define", boxes }).refusals;
		const agentGate = { agent: "task:low", brief: "{{a}}", in: { a: "a[]" }, out: OUT };
		expect(refusals({ g: { ...agentGate, checks: [] } })).toEqual(["g: `checks` names a box or is a non-empty array of box names"]);
		expect(refusals({ g: { ...agentGate, checks: ["bad name"] } })).toEqual([
			"g: `checks` names a box or is a non-empty array of box names",
		]);
		expect(refusals({ g: { ...agentGate, checks: "a", rejects: [1] } })).toEqual([
			"g: `rejects` belongs to a command box that `checks` another; an agent box rejects through its yield",
		]);
		flow.store.submit({ kind: "define", boxes: { a: A, g: { ...agentGate, checks: ["a", "a"] } } });
		expect(flow.store.state.boxes.g?.checks).toEqual({ boxes: ["a"] });
		expect(flow.store.survey().problems).toEqual([]);
	});

	test("a check reaches its box directly or through boxes between them; a box with many items only along the same paths", () => {
		const flow = open();
		const problems = (boxes: Readonly<Record<string, Json>>): readonly string[] => {
			flow.store.submit({ kind: "define", boxes });
			return flow.store.survey().problems;
		};
		const plan: Json = { agent: "task:low", brief: "{{x}}", in: { x: "input.x" }, out: OUT };
		const sum: Json = { agent: "task:low", brief: "{{p}}", in: { p: "plan" }, out: OUT };
		expect(problems({ plan, sum, g: { command: "t {{s}}", in: { s: "sum" }, checks: "plan" } })).toEqual([]);
		const mid: Json = { agent: "task:low", brief: "{{a}}", in: { a: "a[]" }, out: OUT };
		expect(problems({ a: A, mid, g: { command: "t {{m}}", in: { m: "mid[]" }, checks: "a" } })).toEqual([]);
		expect(problems({ a: A, mid, g: { command: "t {{m}}", in: { m: "mid" }, checks: "a" } })).toEqual([
			"g: `a` has many items; take `a[]` as an input so that each item is checked on its own",
		]);
		const splitting: Json = { ...(mid as object), splits: 1, isolated: true };
		expect(problems({ a: A, mid: splitting, g: { command: "t {{m}}", in: { m: "mid[]" }, checks: "a" } })).toEqual([
			"g: `a` has many items; take `a[]` as an input so that each item is checked on its own",
		]);
		expect(problems({ a: A, g: { ...(splitting as object), checks: "a" } })).toEqual([
			"g: checks `a`, which has many items, so it may not split: its parts' paths name no item of `a`",
		]);
	});

	test("a rejection reopens every checked item at its path at once, each given the values the check was given", () => {
		const flow = reviewing();
		flow.store.settle("review#1", 1, done("fine"));
		flow.store.settle("review#0", 1, rejected("a#0 and b#0 disagree"));
		expect(Object.keys(flow.store.state.items).sort()).toEqual(["a#0", "a#1", "b#0", "b#1", "review#1"]);
		const snapshot = { a: "a#0 v1", b: "b#0 v1" };
		expect(flow.store.advance().map((firing) => [firing.key, firing.attempt, firing.chain, firing.continuation])).toEqual([
			["a#0", 2, 2, { kind: "check", check: "review", output: "a#0 and b#0 disagree", snapshot, previous: HANDOFF }],
			["b#0", 2, 2, { kind: "check", check: "review", output: "a#0 and b#0 disagree", snapshot, previous: HANDOFF }],
		]);
		expect(flow.store.everything()).toContain("wire review ← a[], b[] · exit 1 reopens a, b");
	});

	test("when any checked item is in its last allowed session, none is reopened and the check fails `bound_exceeded`", () => {
		const flow = reviewing();
		flow.store.settle("review#0", 1, rejected("no"));
		flow.fire();
		flow.store.settle("a#0", 2, done("a#0 v2"));
		flow.store.settle("b#0", 2, done("b#0 v2"));
		flow.fire();
		flow.store.settle("review#0", 1, rejected("still no"));
		expect(flow.store.state.mode).toMatchObject({ kind: "stopped", cause: { key: "review#0", name: "bound_exceeded" } });
		expect(flow.store.state.items["a#0"]?.phase.kind).toBe("done");
		expect(flow.store.state.items["b#0"]?.phase.kind).toBe("done");
	});

	test("an agent box checks like a command does: its rejection reopens every checked item at its path, and the report says so", () => {
		const flow = reviewing({ agent: "task:low", brief: "{{a}} {{b}}", in: { a: "a[]", b: "b[]" }, out: OUT, checks: ["a", "b"] });
		expect(flow.store.everything()).toContain("wire review ← a[], b[] · reject reopens a, b");
		flow.store.settle("review#0", 1, rejected("disagree"));
		expect(flow.store.state.mode.kind).toBe("running");
		expect(flow.store.advance().map((firing) => [firing.key, firing.attempt, firing.continuation?.kind])).toEqual([
			["a#0", 2, "check"],
			["b#0", 2, "check"],
		]);
	});
});

describe("noEscape", () => {
	const WORK: Json = { agent: "task:low", brief: "Do {{x}} {{y}}", in: { x: "input.x", y: "input.y" }, out: OUT };

	test("`define` turns it on alone, the log keeps it, and a later `define` without it leaves it on", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { work: WORK } });
		expect(flow.store.state.noEscape).toBe(false);
		const verdict = flow.store.submit({ kind: "define", boxes: { work: WORK }, noEscape: true });
		expect(verdict.lines).toContain("noEscape: on");
		expect(flow.log.filter((action) => action.kind === "defined").map((action) => action.noEscape)).toEqual([undefined, true]);
		flow.store.submit({ kind: "define", boxes: { other: { command: "true" } } });
		expect(flow.log.filter((action) => action.kind === "defined").map((action) => action.noEscape)).toEqual([undefined, true, undefined]);
		expect(flow.store.state.noEscape).toBe(true);
	});

	test("`run` is refused while any input a box takes has no value", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { work: WORK }, noEscape: true });
		flow.store.submit({ kind: "supply", name: "x", value: 1 });
		expect(flow.store.submit({ kind: "run" }).refusals).toEqual([
			"input.y: not supplied; with noEscape the flow starts only once every input it needs has a value",
		]);
		flow.store.submit({ kind: "supply", name: "y", value: 2 });
		expect(flow.store.submit({ kind: "run" }).accepted).toBe(true);
	});

	test("a transient failure the box does not handle fires once more; other exceptions and explicit `handle` stand", () => {
		const flow = open();
		flow.store.submit({
			kind: "define",
			boxes: {
				s: { agent: "task:low", brief: "s", out: OUT },
				t: { agent: "task:low", brief: "t", out: OUT, handle: { session: 2 } },
				p: { agent: "task:low", brief: "p", out: OUT },
			},
			noEscape: true,
		});
		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.settle("s", 1, failed("session"));
		flow.store.settle("t", 1, failed("session"));
		expect(flow.fire()).toEqual(["s@2", "t@2"]);
		flow.store.settle("t", 2, failed("session"));
		flow.store.settle("s", 2, failed("schema"));
		expect(flow.fire()).toEqual(["s@3", "t@3"]);
		flow.store.settle("p", 1, failed("spawn"));
		expect(flow.store.state.mode).toMatchObject({ kind: "stopped", cause: { key: "p", name: "spawn" } });
	});
});

describe("splitting", () => {
	const inputsOf = (firings: readonly Firing[]) => firings.map((firing) => [firing.key, firing.inputs]);

	test("a split item is replaced by its parts: each fires as an item of the same box, with the part in place of its element", () => {
		const flow = splitting();
		flow.store.settle("work#0", 1, split("a1", "a2"));
		const firings = flow.store.advance();
		expect(inputsOf(firings)).toEqual([
			["work#0.0", { slice: "a1", issue: "#1" }],
			["work#0.1", { slice: "a2", issue: "#1" }],
		]);
		expect(firings.map((firing) => [firing.depth, firing.continuation])).toEqual([
			[1, { kind: "part", part: 0, of: 2 }],
			[1, { kind: "part", part: 1, of: 2 }],
		]);
		expect(flow.store.changes()).toContain("+ work#0: split in session 1 into 2 parts, work#0.0, work#0.1");
	});

	test("what reads the box reads the leaves: one mirrored item per leaf, keyed by its path, and the whole box as the leaves' values in order", () => {
		const flow = splitting();
		flow.store.settle("work#0", 1, split("a1", "a2"));
		flow.fire();
		flow.store.settle("work#1", 1, done("B"));
		flow.store.settle("work#0.1", 1, done("A2"));
		expect(flow.fire()).toEqual([]);
		flow.store.settle("work#0.0", 1, done("A1"));
		expect(inputsOf(flow.store.advance())).toEqual([
			["check#0.0", { w: "A1" }],
			["check#0.1", { w: "A2" }],
			["check#1", { w: "B" }],
			["reduce", { all: ["A1", "A2", "B"] }],
		]);
		expect(lookup(flow.store.state, "work")).toEqual(["A1", "A2", "B"]);
	});

	test("a check that rejects one leaf reopens that leaf alone", () => {
		const flow = splitting();
		flow.store.settle("work#0", 1, split("a1", "a2"));
		flow.fire();
		for (const [key, value] of [
			["work#0.0", "A1"],
			["work#0.1", "A2"],
			["work#1", "B"],
		] as const)
			flow.store.settle(key, 1, done(value));
		flow.fire();
		flow.store.settle("check#0.0", 1, done("ok"));
		flow.store.settle("check#0.1", 1, { kind: "rejected", output: "a2 is wrong" });
		expect(flow.store.state.items["work#0.1"]?.phase.kind).toBe("reopened");
		expect(Object.keys(flow.store.state.items).sort()).toEqual([
			"check#0.0",
			"check#1",
			"scout",
			"work#0",
			"work#0.0",
			"work#0.1",
			"work#1",
		]);
		expect(flow.fire()).toEqual(["work#0.1@2"]);
	});

	test("an element zipped beside a split item's leaves is paired with each of them", () => {
		const flow = open();
		const review: Json = { command: "review {{w}} {{s}}", in: { w: "work[]", s: "scout.slices[]" } };
		flow.store.submit({ kind: "define", boxes: { scout: SCOUT, work: SPLITTING, review } });
		flow.store.submit({ kind: "supply", name: "issue", value: "#1" });
		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.settle("scout", 1, done({ slices: ["a", "b"] }));
		flow.fire();
		flow.store.settle("work#0", 1, split("a1", "a2"));
		flow.fire();
		for (const [key, value] of [
			["work#0.0", "A1"],
			["work#0.1", "A2"],
			["work#1", "B"],
		] as const)
			flow.store.settle(key, 1, done(value));
		expect(inputsOf(flow.store.advance())).toEqual([
			["review#0.0", { w: "A1", s: "a" }],
			["review#0.1", { w: "A2", s: "a" }],
			["review#1", { w: "B", s: "b" }],
		]);
		expect(flow.store.survey().unpaired).toEqual([]);
	});

	test("a rejection by a check beside a split item's leaves reopens the item whose path covers the check's", () => {
		const flow = open();
		const plain: Json = { agent: "task:low", brief: "Plan {{x}}", in: { x: "input.xs[]" }, out: OUT };
		const splitting: Json = { agent: "task:low", brief: "Do {{x}}", in: { x: "input.xs[]" }, out: OUT, splits: 1, isolated: true };
		const gate: Json = { command: "gate {{p}} {{w}}", in: { p: "plan[]", w: "work[]" }, checks: ["plan", "work"] };
		flow.store.submit({ kind: "define", boxes: { plan: plain, work: splitting, gate } });
		flow.store.submit({ kind: "supply", name: "xs", value: ["x0"] });
		flow.store.submit({ kind: "run" });
		flow.fire();
		flow.store.settle("plan#0", 1, done("P"));
		flow.store.settle("work#0", 1, split("x0a", "x0b"));
		flow.fire();
		flow.store.settle("work#0.0", 1, done("W0"));
		flow.store.settle("work#0.1", 1, done("W1"));
		expect(flow.fire()).toEqual(["gate#0.0@1", "gate#0.1@1"]);
		flow.store.settle("gate#0.1", 1, done("ok"));
		flow.store.settle("gate#0.0", 1, { kind: "rejected", output: "plan and part disagree" });
		expect(flow.store.state.items["plan#0"]?.phase.kind).toBe("reopened");
		expect(flow.store.state.items["work#0.0"]?.phase.kind).toBe("reopened");
		expect(Object.keys(flow.store.state.items).sort()).toEqual(["plan#0", "work#0", "work#0.0", "work#0.1"]);
		expect(flow.fire()).toEqual(["plan#0@2", "work#0.0@2"]);
	});

	test("retracting a split item removes its parts and all computed from them; the item fires again whole", () => {
		const flow = splitting();
		flow.store.settle("work#0", 1, split("a1", "a2"));
		flow.fire();
		flow.store.settle("work#0.1", 1, split("a2x", "a2y"));
		flow.fire();
		for (const key of ["work#0.0", "work#0.1.0", "work#0.1.1", "work#1"]) flow.store.settle(key, 1, done(key));
		expect(flow.fire()).toEqual(["check#0.0@1", "check#0.1.0@1", "check#0.1.1@1", "check#1@1", "reduce@1"]);
		flow.store.submit({ kind: "retract", keys: ["work#0"] });
		expect(Object.keys(flow.store.state.items).sort()).toEqual(["check#1", "scout", "work#1"]);
		expect(flow.fire()).toEqual(["work#0@1"]);
	});

	test("`splits` needs a `[]` input and isolation", () => {
		const flow = open();
		flow.store.submit({ kind: "define", boxes: { lone: { ...(SCOUT as object), splits: 1 } } });
		expect(flow.store.survey().problems).toEqual([
			"lone: `splits` needs a `[]` input; the parts of a split item take the place of its element",
			"lone: `splits` needs `isolated: true`; the parts run as isolated forks of the splitting session",
		]);
	});

	test("a box zipping several `[]` inputs may not split: a part takes the place of one element", () => {
		const flow = open();
		flow.store.submit({
			kind: "define",
			boxes: {
				a: { agent: "task:low", brief: "A {{x}}", in: { x: "input.xs[]" }, out: OUT },
				b: { agent: "task:low", brief: "B {{x}}", in: { x: "input.xs[]" }, out: OUT },
				both: { agent: "task:low", brief: "{{a}} {{b}}", in: { a: "a[]", b: "b[]" }, out: OUT, splits: 1, isolated: true },
			},
		});
		expect(flow.store.survey().problems).toEqual([
			"both: `splits` needs exactly one `[]` input; a part takes the place of one element, not of a pair",
		]);
	});
});

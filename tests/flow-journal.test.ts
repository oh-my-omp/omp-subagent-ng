import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal, passOf, resultsOf } from "../extensions/flow/journal.ts";
import { type Json, type Known, loadCode, PASS_TOOL, type Pass } from "../extensions/flow/kernel.ts";
import { compileFlow } from "../extensions/flow/types.ts";

const scratch = mkdtempSync(join(tmpdir(), "flow-journal-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const newJournal = (source = "", goal: Json = null): Journal => Journal.begin(mkdtempSync(join(scratch, "flow-")), source, goal);

const value = (result: Json): Known => ({ kind: "value", value: result });
const failure = (error: string): Known => ({ kind: "error", error });

function settle(journal: Journal, key: string, command: string, known: Known): void {
	const n = journal.state.calls + 1;
	journal.add({ kind: "called", n, key, call: { kind: "sh", command } });
	journal.add({ kind: "settled", n, known });
}

type PassTool = (args: { goal: Json; results: Record<string, Known> }) => unknown;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

async function passOnce(journal: Journal): Promise<Pass> {
	const compiled = compileFlow(journal.source);
	if (!compiled.ok) throw new Error(compiled.problems.join("\n"));
	const tools = new Map<string, PassTool>();
	await new AsyncFunction("tool", loadCode(compiled.code))((run: PassTool, { name }: { name: string }) => tools.set(name, run));
	const run = tools.get(PASS_TOOL);
	if (run === undefined) throw new Error("the flow registered no pass tool");
	return passOf(run({ goal: journal.state.goal, results: resultsOf(journal.state) }));
}

async function finish(journal: Journal): Promise<{ readonly ran: string[]; readonly end: Pass }> {
	const ran: string[] = [];
	for (;;) {
		const pass = await passOnce(journal);
		if (pass.kind !== "waiting") return { ran, end: pass };
		for (const { key, call } of pass.wanted) {
			if (call.kind !== "sh") throw new Error("this flow calls only sh");
			if (ran.includes(call.command)) throw new Error(`\`${call.command}\` ran twice`);
			ran.push(call.command);
			settle(journal, key, call.command, value(call.command.toUpperCase()));
		}
	}
}

describe("the log on disk", () => {
	test("a torn last line is dropped, and the log can be appended and opened again", () => {
		const journal = newJournal("", "the goal");
		settle(journal, "a", "a", value("A"));
		journal.add({ kind: "called", n: 2, key: "b", call: { kind: "sh", command: "b" } });
		const whole = journal.state;
		appendFileSync(journal.logFile, '{"kind":"settled","n":2,"known":{"kind":"val');

		const reopened = Journal.open(journal.dir);
		expect(reopened.state).toEqual(whole);
		expect(resultsOf(reopened.state)).toEqual({ a: value("A") });

		reopened.add({ kind: "settled", n: 2, known: value("B") });
		const again = Journal.open(journal.dir);
		expect(again.state).toEqual(reopened.state);
		expect(again.state.goal).toBe("the goal");
		expect(resultsOf(again.state)).toEqual({ a: value("A"), b: value("B") });
	});
});

describe("continuing", () => {
	const withFailures = (): Journal => {
		const journal = newJournal();
		settle(journal, "done", "done", value("kept"));
		settle(journal, "caught", "caught", failure("the flow went on"));
		settle(journal, "first", "first", failure("broke"));
		settle(journal, "second", "second", failure("broke too"));
		return journal;
	};
	const keptKeys = (journal: Journal): string[] => {
		const kept = Object.keys(resultsOf(journal.state));
		expect(Object.keys(resultsOf(Journal.open(journal.dir).state))).toEqual(kept);
		return kept;
	};

	test("after an error, exactly the failed calls behind it run again", () => {
		const journal = withFailures();
		journal.add({ kind: "threw", error: "broke", keys: ["first", "second"] });
		expect(keptKeys(journal)).toEqual(["done", "caught", "first", "second"]);
		journal.add({ kind: "continued" });
		expect(keptKeys(journal)).toEqual(["done", "caught"]);
		expect(resultsOf(journal.state)).toEqual({ done: value("kept"), caught: failure("the flow went on") });
		expect(journal.state.phase).toEqual({ kind: "running" });
	});

	test("after an error that names no call, every failed call runs again", () => {
		const journal = withFailures();
		journal.add({ kind: "threw", error: "undefined is not an object", keys: [] });
		journal.add({ kind: "continued" });
		expect(keptKeys(journal)).toEqual(["done"]);
	});

	test("a finished call named behind the error keeps its result", () => {
		const journal = withFailures();
		journal.add({ kind: "threw", error: "broke", keys: ["done", "first"] });
		journal.add({ kind: "continued" });
		expect(keptKeys(journal)).toEqual(["done", "caught", "second"]);
	});

	test("after a stop, failures stay as they are", () => {
		const journal = withFailures();
		journal.add({ kind: "stopped", reason: "stopped on request" });
		journal.add({ kind: "continued" });
		expect(keptKeys(journal)).toEqual(["done", "caught", "first", "second"]);
	});

	test("an edited flow file runs only its new and changed calls", async () => {
		const journal = newJournal(
			`function flow(goal) {
	const parts = goal.map((name) => sh("build " + name));
	return parts.concat(sh("check"));
}`,
			["a", "b"],
		);
		const first = await finish(journal);
		expect(first.ran).toEqual(["build a", "build b", "check"]);
		expect(first.end).toEqual({ kind: "done", value: ["BUILD A", "BUILD B", "CHECK"] });
		journal.add({ kind: "done", value: null });

		journal.replaceSource(`const both = (name) => sh("build " + name) + " + " + sh("review " + name);
function flow(goal) {
	const parts = goal.map((name) => both(name));
	return parts.concat(sh("check --all"), sh("check"));
}`);
		journal.add({ kind: "continued" });
		const second = await finish(Journal.open(journal.dir));
		expect(second.ran).toEqual(["review a", "review b", "check --all"]);
		expect(second.end).toEqual({ kind: "done", value: ["BUILD A + REVIEW A", "BUILD B + REVIEW B", "CHECK --ALL", "CHECK"] });
	});
});

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drive, type Ports, type Reply } from "../extensions/flow/drive.ts";
import { Journal, type Row } from "../extensions/flow/journal.ts";
import { type Call, type FlowFunction, type FlowLibrary, flowLibrary, type Json, type Known } from "../extensions/flow/kernel.ts";

const scratch = mkdtempSync(join(tmpdir(), "flow-drive-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const newJournal = (): Journal => Journal.begin(mkdtempSync(join(scratch, "flow-")), "the flow file", null);

const value = (result: Json): Known => ({ kind: "value", value: result });
const sh = (command: string): Call => ({ kind: "sh", command });
const labelOf = ({ call }: Row): string => (call.kind === "sh" ? call.command : call.role);

type Started = {
	readonly row: Row;
	readonly cutSession: string | undefined;
	readonly signal: AbortSignal;
	readonly finish: (known: Known | undefined) => void;
};

function dispatcher() {
	const started: Started[] = [];
	const waiting: { readonly label: string; readonly found: (call: Started) => void }[] = [];
	const dispatch: Ports["dispatch"] = (row, cutSession, signal) => {
		const { promise, resolve } = Promise.withResolvers<Known | undefined>();
		const call: Started = { row, cutSession, signal, finish: resolve };
		started.push(call);
		for (const wait of waiting) if (wait.label === labelOf(row)) wait.found(call);
		return promise;
	};
	const call = (label: string): Promise<Started> => {
		const known = started.find(({ row }) => labelOf(row) === label);
		if (known !== undefined) return Promise.resolve(known);
		const { promise, resolve } = Promise.withResolvers<Started>();
		waiting.push({ label, found: resolve });
		return promise;
	};
	return { dispatch, call, started, labels: () => started.map(({ row }) => labelOf(row)) };
}

function kernelOf(write: (library: FlowLibrary) => FlowFunction): Pick<Ports, "load" | "pass"> {
	const library = flowLibrary();
	const flow = write(library);
	return {
		load: async () => undefined,
		pass: async (goal, results) => ({ kind: "passed", pass: library.pass(flow, goal, results) }),
	};
}

const untilAborted = new AbortController().signal;

const admit: Ports["admit"] = async () => undefined;

describe("drive", () => {
	test("each call is dispatched once, and its result leads to the next call while others run", async () => {
		const journal = newJournal();
		const calls = dispatcher();
		const kernel = kernelOf((library) => () => ["a", "b"].map((name) => library.sh(`check ${library.sh(`build ${name}`)}`)));
		const driven = drive(journal, { ...kernel, admit, dispatch: calls.dispatch }, untilAborted);
		(await calls.call("build a")).finish(value("A"));
		(await calls.call("check A")).finish(value("A passed"));
		(await calls.call("build b")).finish(value("B"));
		(await calls.call("check B")).finish(value("B passed"));
		await driven;
		expect(journal.state.phase).toEqual({ kind: "done", value: ["A passed", "B passed"] });
		expect(calls.labels()).toEqual(["build a", "build b", "check A", "check B"]);
	});

	test("a call that finished or still runs is not dispatched when a pass names it again", async () => {
		const journal = newJournal();
		const calls = dispatcher();
		const pass: Ports["pass"] = async (_goal, results): Promise<Reply> => {
			const wanted = ["a", "b", ...(results.a ? ["c"] : [])].map((key) => ({ key, call: sh(key) }));
			return { kind: "passed", pass: results.c && results.b ? { kind: "done", value: null } : { kind: "waiting", wanted } };
		};
		const driven = drive(journal, { load: async () => undefined, pass, admit, dispatch: calls.dispatch }, untilAborted);
		(await calls.call("a")).finish(value("A"));
		(await calls.call("c")).finish(value("C"));
		(await calls.call("b")).finish(value("B"));
		await driven;
		expect(calls.labels()).toEqual(["a", "b", "c"]);
	});

	test("a lost kernel loads the file again and the flow goes on with its results", async () => {
		const journal = newJournal();
		const calls = dispatcher();
		const kernel = kernelOf((library) => () => `${library.sh("a")} ${library.sh("b")}`);
		const sources: string[] = [];
		let alive = false;
		const ports: Ports = {
			load: async (source) => {
				sources.push(source);
				alive = true;
				return undefined;
			},
			pass: async (...args) => (alive ? kernel.pass(...args) : { kind: "lost" }),
			admit,
			dispatch: calls.dispatch,
		};
		const driven = drive(journal, ports, untilAborted);
		const a = await calls.call("a");
		alive = false;
		a.finish(value("A"));
		(await calls.call("b")).finish(value("B"));
		await driven;
		expect(journal.state.phase).toEqual({ kind: "done", value: "A B" });
		expect(sources).toEqual([journal.source, journal.source]);
		expect(calls.labels()).toEqual(["a", "b"]);
	});

	test("a kernel that is lost each time ends the flow", async () => {
		const journal = newJournal();
		let loads = 0;
		const ports: Ports = {
			load: async () => {
				loads += 1;
				if (loads > 50) throw new Error("the flow never ends");
				return undefined;
			},
			pass: async () => ({ kind: "lost" }),
			admit,
			dispatch: dispatcher().dispatch,
		};
		await drive(journal, ports, untilAborted);
		expect(loads).toBeGreaterThan(1);
		expect(journal.state.phase).toMatchObject({ kind: "threw", keys: [] });
	});

	test("an abort reaches the running calls and leaves them without a result", async () => {
		const journal = newJournal();
		const calls = dispatcher();
		const stop = new AbortController();
		const kernel = kernelOf((library) => () => ["a", "b"].map((name) => library.sh(`${library.sh(name)} next`)));
		const driven = drive(journal, { ...kernel, admit, dispatch: calls.dispatch }, stop.signal);
		(await calls.call("a")).finish(value("A"));
		const cut = [await calls.call("A next"), await calls.call("b")];
		expect(cut.map(({ signal }) => signal.aborted)).toEqual([false, false]);
		stop.abort();
		expect(cut.map(({ signal }) => signal.aborted)).toEqual([true, true]);
		cut[0]?.finish(undefined);
		cut[1]?.finish(value("too late"));
		await driven;
		const knownOf = (state: Journal["state"]) => Object.fromEntries([...state.rows.values()].map((row) => [labelOf(row), row.known]));
		const expected = { a: value("A"), "A next": undefined, b: undefined };
		expect(knownOf(journal.state)).toEqual(expected);
		expect(knownOf(Journal.open(journal.dir).state)).toEqual(expected);
		expect(calls.labels()).toEqual(["a", "b", "A next"]);
	});

	test("a single cancelled command becomes an error the flow can catch", async () => {
		const journal = newJournal();
		const calls = dispatcher();
		const kernel = kernelOf((library) => () => {
			try {
				return library.sh("a");
			} catch (error) {
				return library.sh(`after: ${error instanceof Error ? error.message : "no message"}`);
			}
		});
		const driven = drive(journal, { ...kernel, admit, dispatch: calls.dispatch }, untilAborted);
		(await calls.call("a")).finish(undefined);
		(await calls.call("after: the call was cancelled")).finish(value("went on"));
		await driven;
		expect(journal.state.phase).toEqual({ kind: "done", value: "went on" });
	});

	test("a single cancelled agent call comes back to the flow as { error }", async () => {
		const journal = newJournal();
		const calls = dispatcher();
		const kernel = kernelOf((library) => {
			const build = library.agent("worker", "Build it.");
			return () => build();
		});
		const driven = drive(journal, { ...kernel, admit, dispatch: calls.dispatch }, untilAborted);
		(await calls.call("worker")).finish(undefined);
		await driven;
		expect([...journal.state.rows.values()].map((row) => row.known)).toEqual([{ kind: "error", error: "the call was cancelled" }]);
		expect(journal.state.phase).toEqual({ kind: "done", value: { error: "the call was cancelled" } });
		expect(calls.labels()).toEqual(["worker"]);
	});

	test("a call that was cut off is dispatched again with its earlier session", async () => {
		const journal = newJournal();
		const write = (library: FlowLibrary): FlowFunction => {
			const build = library.agent("worker", "Build it.");
			return () => `${library.sh("a")} ${build()}`;
		};
		const before = dispatcher();
		const stop = new AbortController();
		const cut = drive(journal, { ...kernelOf(write), admit, dispatch: before.dispatch }, stop.signal);
		(await before.call("a")).finish(value("A"));
		const worker = await before.call("worker");
		expect(worker.cutSession).toBeUndefined();
		journal.add({ kind: "spawned", n: worker.row.n, session: "Flow2_worker" });
		stop.abort();
		worker.finish(undefined);
		await cut;

		const reopened = Journal.open(journal.dir);
		const after = dispatcher();
		const driven = drive(reopened, { ...kernelOf(write), admit, dispatch: after.dispatch }, untilAborted);
		const again = await after.call("worker");
		expect(again.cutSession).toBe("Flow2_worker");
		again.finish(value("B"));
		await driven;
		expect(after.labels()).toEqual(["worker"]);
		expect(reopened.state.phase).toEqual({ kind: "done", value: "A B" });
	});

	test("stopping does not wait for a round's cost check", async () => {
		const journal = newJournal();
		const calls = dispatcher();
		const stop = new AbortController();
		const asked = Promise.withResolvers<void>();
		const kernel = kernelOf((library) => {
			const build = library.agent("worker", "Build it.");
			return () => build();
		});
		const never: Ports["admit"] = () => {
			asked.resolve();
			return new Promise(() => {});
		};
		const driven = drive(journal, { ...kernel, admit: never, dispatch: calls.dispatch }, stop.signal);
		await asked.promise;
		stop.abort();
		await driven;
		expect(calls.labels()).toEqual([]);
	});

	test("a refused round starts none of its calls, keeps the running ones' results, and continuing asks only about new calls", async () => {
		const journal = newJournal();
		const write = (library: FlowLibrary): FlowFunction => {
			const plan = library.agent("planner", "Plan it.");
			const survey = library.agent("scout", "Survey it.");
			const build = library.agent("worker", "Build the slice.");
			return () => ["plan", "survey"].map((step) => (step === "survey" ? survey() : [plan()].flat().map((slice) => build(slice))));
		};
		const asked: string[][] = [];
		const admitting =
			(limit: number): Ports["admit"] =>
			async (round) => {
				asked.push(round.map(({ role, inputs }) => [role, ...inputs].join(" ")));
				return round.length > limit ? "over the limit" : undefined;
			};
		const before = dispatcher();
		const refused = drive(journal, { ...kernelOf(write), admit: admitting(2), dispatch: before.dispatch }, untilAborted);
		(await before.call("planner")).finish(value(["a", "b", "c"]));
		const survey = await before.call("scout");
		await Bun.sleep(5);
		expect(journal.state.phase.kind).toBe("running");
		expect(survey.signal.aborted).toBe(false);
		survey.finish(value("surveyed"));
		await refused;
		expect(journal.state.phase).toEqual({ kind: "threw", error: "over the limit", keys: [] });
		expect(before.labels()).toEqual(["planner", "scout"]);

		journal.add({ kind: "continued" });
		const after = dispatcher();
		const again = drive(journal, { ...kernelOf(write), admit: admitting(3), dispatch: after.dispatch }, untilAborted);
		await after.call("worker");
		await Bun.sleep(5);
		expect(after.labels()).toEqual(["worker", "worker", "worker"]);
		expect(asked).toEqual([
			["planner", "scout"],
			["worker a", "worker b", "worker c"],
			["worker a", "worker b", "worker c"],
		]);
		for (const call of after.started) call.finish(value("built"));
		await again;
		expect(journal.state.phase).toEqual({ kind: "done", value: [["built", "built", "built"], "surveyed"] });
	});
});

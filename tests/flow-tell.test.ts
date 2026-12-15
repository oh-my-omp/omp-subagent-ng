import { afterEach, describe, expect, test } from "bun:test";
import type { Json } from "../extensions/flow/defs.ts";
import { deliverMail, type Flow, type Live, letterText, type Post, requestOf } from "../extensions/flow/index.ts";
import type { Command, Store } from "../extensions/flow/store.ts";
import { done, expectOpenedStoresFold, GATE, OUT, open, SCOUT, WORK } from "./flow-harness.ts";

afterEach(expectOpenedStoresFold);

function working() {
	const flow = open();
	flow.store.submit({ kind: "define", boxes: { scout: SCOUT, work: WORK, gate: GATE } });
	flow.store.submit({ kind: "supply", name: "issue", value: "#1" });
	flow.store.submit({ kind: "run" });
	flow.fire();
	flow.store.settle("scout", 1, done({ slices: ["a", "b", "c"] }));
	return flow;
}

const tell = (keys: string[], note = "failing tests on CI", value: Json = { failing: ["a.test.ts"] }): Command => ({
	kind: "tell",
	keys,
	note,
	value,
});

describe("tell in the store", () => {
	test("a box name reaches every item with a session running or still to run, fired or not", () => {
		const flow = working();
		expect(flow.fire()).toEqual(["work#0@1", "work#1@1", "work#2@1"]);
		flow.store.settle("work#2", 1, done({ n: 2 }));
		const verdict = flow.store.submit(tell(["work"]));
		expect(verdict.accepted).toBe(true);
		expect(Object.keys(flow.store.state.mail).sort()).toEqual(["work#0", "work#1"]);
		expect(verdict.lines).toContain("messages waiting for a session: work#0 (#1), work#1 (#1)");
	});

	test("a box name also reaches items its `limit` holds back", () => {
		const flow = open();
		flow.store.submit({
			kind: "define",
			boxes: { work: { agent: "task:low", brief: "Do {{n}}", in: { n: "input.items[]" }, out: OUT, limit: 1 } },
		});
		flow.store.submit({ kind: "supply", name: "items", value: [1, 2, 3] });
		flow.store.submit({ kind: "run" });
		expect(flow.fire()).toEqual(["work#0@1"]);
		flow.store.submit(tell(["work"]));
		expect(Object.keys(flow.store.state.mail).sort()).toEqual(["work#0", "work#1", "work#2"]);
	});

	test("an item that is ready but has not fired yet can be told, and ids count up per tell", () => {
		const flow = working();
		expect(flow.store.submit(tell(["work#1"])).accepted).toBe(true);
		expect(flow.store.submit(tell(["work#1"], "second", 2)).accepted).toBe(true);
		expect(flow.store.state.mail["work#1"]?.map((letter) => [letter.id, letter.note, letter.value])).toEqual([
			[1, "failing tests on CI", { failing: ["a.test.ts"] }],
			[2, "second", 2],
		]);
	});

	test("refuses a finished item, a command box, an unknown key, an empty note, and applies nothing when any target is refused", () => {
		const flow = working();
		flow.fire();
		flow.store.settle("work#0", 1, done({ n: 0 }));
		expect(flow.store.submit(tell(["work#0", "work#1"])).refusals).toEqual([
			"work#0: finished; no session of it runs again unless it is retracted",
		]);
		expect(flow.store.submit(tell(["gate"])).refusals).toEqual(["gate: a command box runs no session to tell"]);
		expect(flow.store.submit(tell(["nope#3"])).refusals).toEqual(["nope#3: there is no such item or box"]);
		expect(flow.store.submit(tell(["work#1"], "  ")).refusals).toEqual([
			"`tell` needs a `note` saying what the value is and why the session gets it",
		]);
		expect(flow.store.state.mail).toEqual({});
		expect(flow.store.state.sent).toBe(0);
	});

	test("the op needs keys, a note and a value", () => {
		const parsed = requestOf({ op: "tell", keys: ["work"], note: "why", value: { a: 1 } });
		expect(parsed.ok && parsed.value).toEqual({ kind: "command", command: tell(["work"], "why", { a: 1 }) });
		const missing = requestOf({ op: "tell", keys: ["work"], value: 1 });
		expect(missing.ok ? [] : missing.problems).toEqual(["`tell` needs `note`"]);
	});
});

function asFlow(store: Store): Flow {
	return { id: "/s/main.jsonl", store, dir: "/s/main", running: new Map(), live: new Map(), kick: () => {}, driving: false };
}

function goLive(flow: Flow, key: string, session: string): void {
	const box = flow.store.state.boxes.work;
	if (box?.kind !== "agent") throw new Error("work is an agent box");
	const live: Live = { key, attempt: 1, box, allowed: { raises: [], reject: false, split: false }, split: { kind: "none" } };
	flow.store.spawned(key, 1, session);
	flow.live.set(session, live);
}

describe("delivering what was told", () => {
	test("a running session gets the message now; an item without one keeps it until its session goes live", async () => {
		const opened = working();
		opened.fire();
		const flow = asFlow(opened.store);
		goLive(flow, "work#0", "S0");
		flow.store.submit(tell(["work#0", "work#1"]));
		const posted: [string, string][] = [];
		const post: Post = async (session, content) => {
			posted.push([session, content]);
			return undefined;
		};

		expect(await deliverMail(flow, post)).toEqual(["told work#0: message #1 delivered to session S0"]);
		const letter = { id: 1, note: "failing tests on CI", value: { failing: ["a.test.ts"] } };
		expect(posted).toEqual([["S0", letterText("work#0", letter)]]);
		expect(letterText("work#0", letter)).toContain("failing tests on CI\n\n{");
		expect(Object.keys(flow.store.state.mail)).toEqual(["work#1"]);

		goLive(flow, "work#1", "S1");
		expect(await deliverMail(flow, post, "work#1")).toEqual(["told work#1: message #1 delivered to session S1"]);
		expect(flow.store.state.mail).toEqual({});
		expect(await deliverMail(flow, post)).toEqual([]);
		expect(posted.map(([session]) => session)).toEqual(["S0", "S1"]);
	});

	test("two deliveries racing for one session send each message once", async () => {
		const opened = working();
		opened.fire();
		const flow = asFlow(opened.store);
		goLive(flow, "work#0", "S0");
		flow.store.submit(tell(["work#0"]));
		const sessions: string[] = [];
		const held = Promise.withResolvers<undefined>();
		const post: Post = (session) => {
			sessions.push(session);
			return held.promise;
		};
		const both = Promise.all([deliverMail(flow, post), deliverMail(flow, post, "work#0")]);
		held.resolve(undefined);
		await both;
		expect(sessions).toEqual(["S0"]);
	});

	test("a message the host could not deliver waits again for the item's next session", async () => {
		const opened = working();
		opened.fire();
		const flow = asFlow(opened.store);
		goLive(flow, "work#0", "S0");
		flow.store.submit(tell(["work#0"]));
		const lines = await deliverMail(flow, async () => "Agent S0 is not running");
		expect(lines).toEqual([
			"told work#0: message #1 did not reach session S0 (Agent S0 is not running); it waits for the item's next session",
		]);
		expect(flow.store.state.mail["work#0"]?.map((letter) => letter.id)).toEqual([1]);
	});
});

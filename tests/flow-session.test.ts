import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Shell } from "@oh-my-pi/pi-natives";
import { fill, type Json, shellWord } from "../extensions/flow/defs.ts";
import type { Firing } from "../extensions/flow/plan.ts";
import { allowedOf, briefOf, commandOutcome, interpret, yieldSchema } from "../extensions/flow/session.ts";
import { done, expectOpenedStoresFold, HANDOFF, OUT, open, split, splitting } from "./flow-harness.ts";

afterEach(expectOpenedStoresFold);

describe("what a session is told and hands back", () => {
	const store = open().store;
	store.submit({
		kind: "define",
		boxes: { work: { agent: "task:low", brief: "Do {{slice}}", in: { slice: "input.s" }, out: OUT, raises: ["question"] } },
	});
	const box = store.state.boxes.work;
	if (box?.kind !== "agent") throw new Error("work is an agent box");
	const first: Firing = {
		key: "work",
		box: "work",
		attempt: 1,
		inputs: { slice: "a" },
		continuation: null,
		earlier: undefined,
		depth: 0,
		chain: 1,
	};
	const allowed = allowedOf(store.state, box, first);

	test("a continuation carries the earlier handoff and the answer, since the session itself is new", () => {
		const firing: Firing = {
			...first,
			attempt: 2,
			continuation: { kind: "answer", answer: "the second", previous: HANDOFF },
			earlier: { session: "S1", yielded: true },
			chain: 2,
		};
		const brief = briefOf(box, firing, allowedOf(store.state, box, firing), { board: "/notes/work.md", inherited: false });
		expect(brief).toStartWith("Do a\n\n## Notes file\n`/notes/work.md`");
		expect(brief).toContain(JSON.stringify(HANDOFF, null, 1));
		expect(brief).toContain("the second");
		expect(brief).not.toContain("## Earlier work");
	});

	test("a session reopened by a check is given the earlier handoff, the check's output and what the check was given", () => {
		const reopened = (snapshot: Readonly<Record<string, Json>>): string => {
			const firing: Firing = {
				...first,
				attempt: 2,
				continuation: { kind: "check", check: "gate", output: "expected 3, got 2", snapshot, previous: HANDOFF },
				earlier: { session: "S1", yielded: true },
				chain: 2,
			};
			return briefOf(box, firing, allowedOf(store.state, box, firing), { board: "/notes/work.md", inherited: false });
		};
		const brief = reopened({ a: { n: 1 }, b: "partner result" });
		expect(brief).toContain("the check `gate`");
		expect(brief).toContain(JSON.stringify(HANDOFF, null, 1));
		expect(brief).toContain("expected 3, got 2");
		expect(brief).toContain(`### a\n${JSON.stringify({ n: 1 }, null, 1)}\n### b\npartner result`);
		const old = reopened({});
		expect(old).toContain("expected 3, got 2");
		expect(old).not.toContain("was given in that round");
	});

	test("the result schema requires a handoff and offers only the declared raise types", () => {
		const schema = yieldSchema(box, allowed);
		expect(schema.required).toEqual(["status", "handoff"]);
		expect(schema.properties).toMatchObject({ raise: { enum: ["question"] } });
	});

	test("yielded data outside the protocol is the runtime exception `protocol`", () => {
		expect(interpret(box, allowed, { status: "done", value: 1 }, undefined)).toMatchObject({ kind: "failed", name: "protocol" });
		expect(interpret(box, allowed, { status: "raise", raise: "other", detail: "", handoff: HANDOFF }, undefined)).toMatchObject({
			kind: "failed",
			name: "protocol",
		});
		expect(interpret(box, allowed, { status: "raise", raise: "question", detail: "which?", handoff: HANDOFF }, undefined)).toEqual({
			kind: "raise",
			type: "question",
			detail: "which?",
			handoff: HANDOFF,
		});
		expect(interpret(box, allowed, { status: "done", value: { n: 1 }, handoff: HANDOFF }, undefined)).toEqual(done({ n: 1 }));
		expect(interpret(box, allowed, { status: "reject", feedback: "no", handoff: HANDOFF }, undefined)).toMatchObject({
			kind: "failed",
			name: "protocol",
		});
	});

	test("an item's last allowed session is offered no raise, and a raise it yields anyway is `protocol`", () => {
		const last = allowedOf(store.state, box, { ...first, attempt: 3, chain: 3 });
		expect(last.raises).toEqual([]);
		expect(yieldSchema(box, last).properties).toMatchObject({ status: { enum: ["done"] } });
		expect(yieldSchema(box, last).properties).not.toHaveProperty("raise");
		expect(briefOf(box, first, last, { board: "/notes/work.md", inherited: false })).not.toContain('"status": "raise"');
		expect(interpret(box, last, { status: "raise", raise: "question", detail: "?", handoff: HANDOFF }, undefined)).toMatchObject({
			kind: "failed",
			name: "protocol",
		});
	});

	test("with noEscape a session is offered only the raises a box of the flow answers", () => {
		const flow = open();
		const work: Json = { agent: "task:low", brief: "w", out: OUT, raises: ["question", "ask_user"] };
		const answer: Json = { agent: "task:mid", brief: "{{r}}", in: { r: "work!question" }, out: OUT };
		flow.store.submit({ kind: "define", boxes: { work, answer } });
		const sealed = flow.store.state.boxes.work;
		if (sealed?.kind !== "agent") throw new Error("work is an agent box");
		const firing: Firing = { ...first, inputs: {} };
		expect(allowedOf(flow.store.state, sealed, firing).raises).toEqual(["question", "ask_user"]);
		flow.store.submit({ kind: "define", boxes: {}, noEscape: true });
		const offered = allowedOf(flow.store.state, sealed, firing);
		expect(offered.raises).toEqual(["question"]);
		expect(yieldSchema(sealed, offered).properties).toMatchObject({ raise: { enum: ["question"] } });
		expect(interpret(sealed, offered, { status: "raise", raise: "ask_user", detail: "?", handoff: HANDOFF }, undefined)).toMatchObject({
			kind: "failed",
			name: "protocol",
		});
		flow.store.submit({ kind: "define", boxes: { answer: null } });
		const none = allowedOf(flow.store.state, sealed, firing);
		expect(yieldSchema(sealed, none).properties).toMatchObject({ status: { enum: ["done"] } });
		expect(yieldSchema(sealed, none).properties).not.toHaveProperty("detail");
	});

	test("an agent box that checks others may reject with feedback, which reopens what it checks", () => {
		const flow = open();
		const work: Json = { agent: "task:low", brief: "w {{x}}", in: { x: "input.xs[]" }, out: OUT };
		const review: Json = { agent: "task:mid", brief: "r {{w}}", in: { w: "work[]" }, out: OUT, checks: "work" };
		flow.store.submit({ kind: "define", boxes: { work, review } });
		const gate = flow.store.state.boxes.review;
		if (gate?.kind !== "agent") throw new Error("review is an agent box");
		const firing: Firing = { ...first, key: "review#0", box: "review", inputs: { w: 1 } };
		const offered = allowedOf(flow.store.state, gate, firing);
		expect(yieldSchema(gate, offered).properties).toMatchObject({ status: { enum: ["done", "reject"] }, feedback: { type: "string" } });
		expect(briefOf(gate, firing, offered, { board: "/notes/r.md", inherited: false })).toContain('{"status": "reject", "feedback": "…"');
		expect(interpret(gate, offered, { status: "reject", feedback: "the sum is off", handoff: HANDOFF }, undefined)).toEqual({
			kind: "rejected",
			output: "the sum is off",
		});
		expect(interpret(gate, offered, { status: "reject", feedback: " ", handoff: HANDOFF }, undefined)).toMatchObject({
			kind: "failed",
			name: "protocol",
		});
	});
});

describe("what a split session is offered and told", () => {
	test("a split is yielded only after the author approved its parts, within the depth `splits` allows", () => {
		const flow = splitting();
		const box = flow.store.state.boxes.work;
		if (box?.kind !== "agent") throw new Error("work is an agent box");
		const at = (depth: number) =>
			allowedOf(flow.store.state, box, {
				key: "work#0",
				box: "work",
				attempt: 1,
				inputs: {},
				continuation: null,
				earlier: undefined,
				depth,
				chain: 1,
			});
		expect(yieldSchema(box, at(1)).properties).toMatchObject({ status: { enum: ["done", "split"] } });
		expect(yieldSchema(box, at(1)).properties).not.toHaveProperty("parts");
		expect(yieldSchema(box, at(2)).properties).toMatchObject({ status: { enum: ["done"] } });
		expect(interpret(box, at(2), { status: "split", handoff: HANDOFF }, ["x", "y"])).toMatchObject({ kind: "failed", name: "protocol" });
		expect(interpret(box, at(0), { status: "split", handoff: HANDOFF }, undefined)).toMatchObject({ kind: "failed", name: "protocol" });
		expect(interpret(box, at(0), { status: "split", handoff: HANDOFF }, ["x", "y"])).toEqual(split("x", "y"));
		expect(interpret(box, at(0), { status: "done", value: { n: 1 }, handoff: HANDOFF }, ["x", "y"])).toEqual(done({ n: 1 }));
	});

	test("a part is the fork of the splitting session told which part it does, not told to resume unfinished work", () => {
		const flow = splitting();
		const box = flow.store.state.boxes.work;
		if (box?.kind !== "agent") throw new Error("work is an agent box");
		flow.store.settle("work#0", 1, split("a1", "a2"));
		const [part] = flow.store.advance();
		if (!part) throw new Error("a part fires");
		const brief = briefOf(box, part, allowedOf(flow.store.state, box, part), { board: "/notes/work#0.0.md", inherited: true });
		expect(brief).toStartWith("## Your part");
		expect(brief).toContain("one of 2 forks of that session");
		expect(brief).toContain("This fork is given part 1");
		expect(brief).toContain("\n\nDo a1 for #1\n\n");
		expect(brief).not.toContain("## Earlier work");
		expect(brief).toContain("`flow_split`");
	});
});

describe("command boxes", () => {
	test("only the exit codes in `rejects` reopen the checked item; any other non-zero exit is the `exit` exception", () => {
		const flow = open();
		const work: Json = { agent: "task:low", brief: "Do {{slice}}", in: { slice: "input.slices[]" }, out: OUT };
		const check = { command: "check {{work}}", in: { work: "work[]" }, checks: "work" };
		const define = (rejects: Json | undefined) => {
			flow.store.submit({ kind: "define", boxes: { work, check: { ...check, ...(rejects ? { rejects } : {}) } } });
			const box = flow.store.state.boxes.check;
			if (box?.kind !== "command") throw new Error("check is a command box");
			return box;
		};
		const run = (exitCode: number) => ({ exitCode, timedOut: false, cancelled: false, output: "out" });
		const usual = define(undefined);
		expect(commandOutcome(usual, run(1))).toEqual({ kind: "rejected", output: "exit code 1:\nout" });
		expect(commandOutcome(usual, run(2))).toMatchObject({ kind: "failed", name: "exit" });
		expect(commandOutcome(usual, run(127))).toMatchObject({ kind: "failed", name: "exit" });
		const typed = define([1, 2]);
		expect(commandOutcome(typed, run(2))).toMatchObject({ kind: "rejected" });
		expect(commandOutcome(typed, run(124))).toMatchObject({ kind: "failed", name: "exit" });
		expect(commandOutcome(typed, run(0))).toEqual({ kind: "done", value: "out", handoff: null });
	});

	test("`parse` reads the output of a command that exited 0, and `out` checks what it read", () => {
		const flow = open();
		const boxOf = (data: Json) => {
			const verdict = flow.store.submit({ kind: "define", boxes: { probe: data } });
			expect(verdict.refusals).toEqual([]);
			const box = flow.store.state.boxes.probe;
			if (box?.kind !== "command") throw new Error("probe is a command box");
			return box;
		};
		const exited = (output: string) => ({ exitCode: 0, timedOut: false, cancelled: false, output });
		const json = boxOf({ command: "gh pr list --json number", parse: "json", out: { type: "array", items: { type: "object" } } });
		expect(commandOutcome(json, exited('[{"number":1}]\n'))).toEqual({ kind: "done", value: [{ number: 1 }], handoff: null });
		expect(commandOutcome(json, exited("{nope"))).toMatchObject({ kind: "failed", name: "parse" });
		const mismatch = commandOutcome(json, exited("[1]"));
		expect(mismatch).toMatchObject({ kind: "failed", name: "schema" });
		expect(mismatch.kind === "failed" && mismatch.reason).toStartWith("the parsed output does not match `out`: 0:");
		const lines = boxOf({ command: "git ls-files", parse: "lines", out: { type: "array", minItems: 1 } });
		expect(commandOutcome(lines, exited("  a.ts\n\nb.ts  \n"))).toEqual({ kind: "done", value: ["a.ts", "b.ts"], handoff: null });
		expect(commandOutcome(lines, exited("\n"))).toMatchObject({ kind: "failed", name: "schema" });
		const text = boxOf({ command: "date" });
		expect(commandOutcome(text, exited("today \n"))).toEqual({ kind: "done", value: "today", handoff: null });
	});

	test("a command box refuses an unknown `parse` and an `out` that is not a usable schema", () => {
		const flow = open();
		const verdict = flow.store.submit({
			kind: "define",
			boxes: { a: { command: "true", parse: "yaml" }, b: { command: "true", out: "string" }, c: { command: "true", out: { type: 3 } } },
		});
		expect(verdict.refusals).toEqual([
			"a: `parse` is `json` or `lines`",
			"b: `out` is the JSON Schema of the result",
			"c: `out` is not a usable JSON Schema: invalid JSON schema",
		]);
	});

	test("an input reaches the command the omp shell runs as one word, whatever characters it holds", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "flow-command-"));
		try {
			const nasty = 'it\'s "$HOME" `echo injected` $(echo injected) \\ ; echo injected > injected; * ?\nsecond line';
			let output = "";
			const result = await new Shell().run({ command: fill("printf %s {{text}}", { text: nasty }, shellWord), cwd }, (error, chunk) => {
				if (error === null) output += chunk;
			});
			expect(output).toBe(nasty);
			expect(result.exitCode).toBe(0);
			expect(fs.readdirSync(cwd)).toEqual([]);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
});

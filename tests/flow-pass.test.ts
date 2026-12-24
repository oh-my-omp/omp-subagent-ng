import { describe, expect, test } from "bun:test";
import {
	type Call,
	type FlowFunction,
	type FlowLibrary,
	flowLibrary,
	type Json,
	type Known,
	type Pass,
} from "../extensions/flow/kernel.ts";

type Results = Record<string, Known>;
type Wanted = Extract<Pass, { kind: "waiting" }>["wanted"];

const value = (result: Json): Known => ({ kind: "value", value: result });
const failure = (error: string): Known => ({ kind: "error", error });

const wantedOf = (pass: Pass): Wanted => {
	if (pass.kind !== "waiting") throw new Error(`the pass did not wait: ${JSON.stringify(pass)}`);
	return pass.wanted;
};

const labelOf = (call: Call): string => (call.kind === "sh" ? call.command : [call.role, ...call.inputs].join(" "));
const labels = (pass: Pass): string[] => wantedOf(pass).map(({ call }) => labelOf(call));

const answered = (pass: Pass, answer: (label: string) => Known | undefined): Results =>
	Object.fromEntries(
		wantedOf(pass).flatMap(({ key, call }) => {
			const known = answer(labelOf(call));
			return known === undefined ? [] : [[key, known]];
		}),
	);

const keyOf = (pass: Pass, label: string): string => {
	const found = wantedOf(pass).find(({ call }) => labelOf(call) === label);
	if (found === undefined) throw new Error(`the pass did not ask for ${label}`);
	return found.key;
};

function passesOf(write: (library: FlowLibrary) => FlowFunction): (results?: Results, goal?: Json) => Pass {
	const library = flowLibrary();
	const flow = write(library);
	return (results = {}, goal = null) => library.pass(flow, goal, results);
}

describe("calls written one after another", () => {
	test("a stored result is returned and not asked for again", () => {
		const pass = passesOf(({ agent, sh }) => {
			const build = agent("worker", "Build it.");
			return (goal) => `${build(goal)}, ${sh("bun test")}`;
		});
		const first = pass({}, "a.ts");
		expect(labels(first)).toEqual(["worker a.ts"]);
		const built = answered(first, () => value("built"));
		const second = pass(built, "a.ts");
		expect(labels(second)).toEqual(["bun test"]);
		expect(pass({ ...built, ...answered(second, () => value("green")) }, "a.ts")).toEqual({ kind: "done", value: "built, green" });
	});

	test("equal calls at one place keep their own results", () => {
		const pass = passesOf(
			({ sh }) =>
				() =>
					`${sh("date")} ${sh("date")}`,
		);
		const first = pass();
		const one = answered(first, () => value("monday"));
		const second = pass(one);
		expect(labels(second)).toEqual(["date"]);
		const two = answered(second, () => value("tuesday"));
		expect(pass({ ...one, ...two })).toEqual({ kind: "done", value: "monday tuesday" });
	});
});

describe("map", () => {
	test("one pass asks for the missing calls of all elements, also in a nested map", () => {
		const pass = passesOf(
			({ sh }) =>
				() =>
					["a", "b"].map((outer) => [1, 2].map((inner) => sh(`${outer}${inner}`))),
		);
		const first = pass();
		expect(labels(first)).toEqual(["a1", "a2", "b1", "b2"]);
		const partly = answered(first, (label) => (label === "a2" ? value("A2") : undefined));
		expect(labels(pass(partly))).toEqual(["a1", "b1", "b2"]);
		expect(pass(answered(first, (label) => value(label.toUpperCase())))).toEqual({
			kind: "done",
			value: [
				["A1", "A2"],
				["B1", "B2"],
			],
		});
	});

	test("what follows a map waits until every element has its result", () => {
		const pass = passesOf(({ sh }) => () => {
			const parts = ["a", "b"].map((name) => sh(name));
			return sh(`join ${parts.join(" ")}`);
		});
		const first = pass();
		const one = answered(first, (label) => (label === "a" ? value("A") : undefined));
		expect(labels(pass(one))).toEqual(["b"]);
		expect(labels(pass(answered(first, (label) => value(label.toUpperCase()))))).toEqual(["join A B"]);
	});

	test("equal calls in different elements and different maps keep their own results", () => {
		const pass = passesOf(({ sh }) => () => [["x", "x"].map((name) => sh(name)), ["x"].map((name) => sh(name))]);
		const first = pass();
		const one = Object.fromEntries(wantedOf(first).map(({ key }, index) => [key, value(`first ${index}`)]));
		expect(Object.keys(one)).toHaveLength(2);
		const second = pass(one);
		expect(labels(second)).toEqual(["x"]);
		expect(pass({ ...one, ...answered(second, () => value("other map")) })).toEqual({
			kind: "done",
			value: [["first 0", "first 1"], ["other map"]],
		});
	});

	test("an element that gets ahead of another does not take over the other's equal call", () => {
		const pass = passesOf(
			({ sh }) =>
				() =>
					["a", "b"].map((name) => `${sh(name)} ${sh("date")}`),
		);
		const first = pass();
		const ahead = answered(first, (label) => (label === "b" ? value("B") : undefined));
		const second = pass(ahead);
		expect(labels(second)).toEqual(["a", "date"]);
		const later = answered(second, (label) => value(label === "a" ? "A" : "monday"));
		const third = pass({ ...ahead, ...later });
		expect(labels(third)).toEqual(["date"]);
		expect(pass({ ...ahead, ...later, ...answered(third, () => value("tuesday")) })).toEqual({
			kind: "done",
			value: ["A tuesday", "B monday"],
		});
	});

	test("a failed call is thrown only after every other element finished, and the keys name all failed calls", () => {
		const pass = passesOf(
			({ sh }) =>
				() =>
					["a", "b", "c", "d"].map((outer) => (outer === "c" ? ["c1", "c2"].map((inner) => sh(inner)) : sh(outer))),
		);
		const first = pass();
		const failing = ["b", "c1", "c2"];
		const settled = (label: string): Known => (failing.includes(label) ? failure(`${label} broke`) : value(label));
		expect(labels(pass(answered(first, (label) => (label === "d" ? undefined : settled(label)))))).toEqual(["d"]);
		const threw = pass(answered(first, settled));
		expect(threw).toMatchObject({ kind: "threw", error: "b broke" });
		expect(threw.kind === "threw" && [...threw.keys].sort()).toEqual(failing.map((label) => keyOf(first, label)).sort());
	});

	test("a failed command's error reaches the catch of its element while other elements still wait", () => {
		const pass = passesOf(({ agent, sh }) => {
			const rule = agent("adjudicator", "Decide it.");
			return () =>
				["a", "b"].map((name) => {
					try {
						return sh(name);
					} catch (error) {
						return rule(error instanceof Error ? error.message : "no message");
					}
				});
		});
		const first = pass();
		const failed = answered(first, (label) => (label === "a" ? failure("which name?") : undefined));
		const second = pass(failed);
		expect(labels(second)).toEqual(["adjudicator which name?", "b"]);
		expect(pass({ ...failed, ...answered(second, (label) => value(label === "b" ? "built" : "ruled")) })).toEqual({
			kind: "done",
			value: ["ruled", "built"],
		});
	});
});

describe("a failed agent call", () => {
	const errorOf = (result: Json): string | undefined =>
		typeof result === "object" && result !== null && "error" in result ? String(result.error) : undefined;

	test("is returned as { error }, and the flow goes on with it", () => {
		const pass = passesOf(({ agent }) => {
			const build = agent("worker", "Build it.");
			const rule = agent("adjudicator", "Decide it.");
			return () => {
				const built = build("a.ts");
				const question = errorOf(built);
				return question === undefined ? built : [built, rule(question)];
			};
		});
		const first = pass();
		const failed = answered(first, () => failure("which name?"));
		const second = pass(failed);
		expect(labels(second)).toEqual(["adjudicator which name?"]);
		expect(pass({ ...failed, ...answered(second, () => value("this one")) })).toEqual({
			kind: "done",
			value: [{ error: "which name?" }, "this one"],
		});
	});

	test("takes its element's place in a map, which returns every element", () => {
		const pass = passesOf(({ agent }) => {
			const build = agent("worker", "Build it.");
			return () => ["a", "b", "c"].map((name) => build(name));
		});
		const first = pass();
		const known = (label: string): Known => (label === "worker b" ? failure("b broke") : value(label));
		expect(labels(pass(answered(first, (label) => (label === "worker c" ? undefined : known(label)))))).toEqual(["worker c"]);
		expect(pass(answered(first, known))).toEqual({ kind: "done", value: ["worker a", { error: "b broke" }, "worker c"] });
	});

	test("thrown on by the flow itself, names no call", () => {
		const pass = passesOf(({ agent }) => {
			const build = agent("worker", "Build it.");
			return () => {
				const failed = errorOf(build("a.ts"));
				if (failed !== undefined) throw new Error(failed);
				return "built";
			};
		});
		expect(pass(answered(pass(), () => failure("b broke")))).toEqual({ kind: "threw", error: "b broke", keys: [] });
	});

	test.each<[string, unknown[], string]>([
		["a missing input", [], "without its input `file`"],
		["a surplus input", ["a.ts", "b.ts"], "called with 2 inputs"],
	])("%s is thrown instead", (_name, inputs, problem) => {
		const types = { inputs: [{ name: "file", optional: false, schema: { type: "string" } }], result: { type: "string" } };
		const threw = passesOf(({ agent }) => {
			const build = agent("worker", "Build it.", {}, types);
			return () => build(...inputs);
		})();
		expect(threw).toMatchObject({ kind: "threw", keys: [] });
		expect(threw.kind === "threw" && threw.error).toContain(problem);
	});
});

describe("the edges of a pass", () => {
	const nativeMap = Array.prototype.map;

	test.each<[string, (library: FlowLibrary) => FlowFunction, Pass["kind"]]>([
		["finished", () => () => [1].map((n) => n), "done"],
		[
			"waited",
			({ sh }) =>
				() =>
					["a"].map((name) => sh(name)),
			"waiting",
		],
		[
			"threw",
			() => () => {
				throw new Error("broken");
			},
			"threw",
		],
	])("Array.prototype.map is the native one after a pass that %s", (_name, write, kind) => {
		let during: unknown;
		const pass = passesOf((library) => {
			const flow = write(library);
			return (goal) => {
				during = Array.prototype.map;
				return flow(goal);
			};
		});
		expect(pass().kind).toBe(kind);
		expect(during).not.toBe(nativeMap);
		expect(Array.prototype.map).toBe(nativeMap);
	});

	test("a map written before another one leaves the later one's results in place", () => {
		const build = (extended: boolean) =>
			passesOf(({ sh }) => () => {
				if (extended) ["x"].map((name) => name.toUpperCase());
				return ["a", "b"].map((name) => sh(name));
			});
		const results = answered(build(false)(), (label) => value(label));
		expect(build(true)(results)).toEqual({ kind: "done", value: ["a", "b"] });
	});

	test.each<[string, (library: FlowLibrary) => FlowFunction]>([
		["without a call", () => async () => "done"],
		[
			"before its call is asked for",
			({ sh }) =>
				async () =>
					sh("date"),
		],
	])("an async flow is refused %s", (_name, write) => {
		const threw = passesOf(write)();
		expect(threw).toMatchObject({ kind: "threw", keys: [] });
		expect(threw.kind === "threw" && threw.error).toContain("async");
	});

	test("agents and sh are refused outside flow, before and after a pass", () => {
		const { agent, sh, pass } = flowLibrary();
		const build = agent("worker", "Build it.");
		expect(() => build("a.ts")).toThrow("only inside flow(goal)");
		expect(() => sh("date")).toThrow("only inside flow(goal)");
		expect(pass(() => "done", null, {})).toEqual({ kind: "done", value: "done" });
		expect(() => build("a.ts")).toThrow("only inside flow(goal)");
	});
});

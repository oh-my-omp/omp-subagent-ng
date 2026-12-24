import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignmentOf } from "../extensions/flow/dispatch.ts";
import { Journal, passOf } from "../extensions/flow/journal.ts";
import { type Call, type Json, type Known, loadCode, PASS_TOOL, type Pass } from "../extensions/flow/kernel.ts";
import { compileFlow, goalProblem } from "../extensions/flow/types.ts";

const scratch = mkdtempSync(join(tmpdir(), "flow-types-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type PassTool = (args: { goal: Json; results: Record<string, Known> }) => unknown;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

const compiled = (source: string) => {
	const result = compileFlow(source);
	if (!result.ok) throw new Error(result.problems.join("\n"));
	return result;
};

const problemsOf = (source: string): readonly string[] => {
	const result = compileFlow(source);
	return result.ok ? [] : result.problems;
};

async function passes(source: string): Promise<(goal: Json, results?: Record<string, Known>) => Pass> {
	const tools = new Map<string, PassTool>();
	await new AsyncFunction("tool", loadCode(compiled(source).code))((run: PassTool, { name }: { name: string }) => tools.set(name, run));
	const run = tools.get(PASS_TOOL);
	if (run === undefined) throw new Error("the flow registered no pass tool");
	return (goal, results = {}) => passOf(run({ goal, results }));
}

const wantedOf = (pass: Pass): Extract<Call, { kind: "agent" }>[] => {
	if (pass.kind !== "waiting") throw new Error(`the pass did not wait: ${JSON.stringify(pass)}`);
	return pass.wanted.flatMap(({ call }) => (call.kind === "agent" ? [call] : []));
};

const SLICE = 'type Level = "low" | "high";\ntype Slice = { file: string; level: Level; lines?: number[] };\n';
const SLICE_SCHEMA = {
	type: "object",
	properties: { file: { type: "string" }, level: { enum: ["low", "high"] }, lines: { type: "array", items: { type: "number" } } },
	required: ["file", "level"],
};

describe("types of a flow file", () => {
	test("an agent's input and result types reach its call as named schemas", async () => {
		const pass = await passes(`${SLICE}
type Build = (slice: Slice, failure?: string) => { passed: Record<string, boolean> };
const build = agent<Build>("w", "Build it.", { model: "m" });
function flow(goal: Slice[]) { return goal.map((slice) => build(slice, undefined)); }`);
		const goal = [
			{ file: "a.ts", level: "low" },
			{ file: "b.ts", level: "high" },
		];
		const calls = wantedOf(pass(goal));
		expect(calls.map((call) => call.inputs)).toEqual([[goal[0]], [goal[1]]] as Json[][]);
		expect(calls[0]?.model).toBe("m");
		expect(calls[0]?.types).toEqual({
			inputs: [
				{ name: "slice", optional: false, schema: SLICE_SCHEMA },
				{ name: "failure", optional: true, schema: { type: "string" } },
			],
			result: {
				type: "object",
				properties: { passed: { type: "object", additionalProperties: { type: "boolean" } } },
				required: ["passed"],
			},
		});
	});

	test("the subagent reads an object under its name with schema and value", async () => {
		const pass = await passes(`${SLICE}
const build = agent<(slice: Slice, note: string) => string>("w", "Build it.");
function flow(goal: Slice) { return build(goal, "careful"); }`);
		const [call] = wantedOf(pass({ file: "a.ts", level: "low" }));
		if (call === undefined) throw new Error("no call was made");
		const text = assignmentOf(call);
		expect(text).toContain(`## slice\nIts JSON Schema:\n\`\`\`json\n${JSON.stringify(SLICE_SCHEMA, null, 1)}`);
		expect(text).toContain('Its value:\n```json\n{\n "file": "a.ts",\n "level": "low"\n}');
		expect(text).toContain("## note\ncareful");
	});

	test("an object given to an agent without a type stops the flow and names the agent", async () => {
		const pass = await passes('const build = agent("w", "Build it.");\nfunction flow() { return build([{ file: "a.ts" }]); }');
		const result = pass(null);
		expect(result.kind).toBe("threw");
		expect(result.kind === "threw" && result.error).toContain('input 1 of agent "w" is or holds an object');
	});

	test("a failed agent call is returned as a value, a failed command is thrown", async () => {
		const pass = await passes(`const build = agent<(name: string) => string[]>("w", "Build it.");
function flow(goal: string[]) {
	const done = goal.map((name) => build(name));
	const failed = done.flatMap((one) => ("error" in one ? [one.error] : []));
	try { sh("false"); } catch (error) { failed.push(error.message); }
	return { done, failed };
}`);
		const first = pass(["a", "b"]);
		if (first.kind !== "waiting") throw new Error("the first pass did not wait");
		const [a, b] = first.wanted;
		if (a === undefined || b === undefined) throw new Error("the calls of both elements are wanted at once");
		const results: Record<string, Known> = {
			[a.key]: { kind: "error", error: "which file?" },
			[b.key]: { kind: "value", value: ["b.ts"] },
		};
		const second = pass(["a", "b"], results);
		if (second.kind !== "waiting") throw new Error("the second pass did not wait");
		expect(second.wanted.map(({ call }) => call)).toEqual([{ kind: "sh", command: "false" }]);
		const [command] = second.wanted;
		const last = pass(["a", "b"], { ...results, [command?.key ?? ""]: { kind: "error", error: "exit 1" } });
		expect(last).toEqual({ kind: "done", value: { done: [{ error: "which file?" }, ["b.ts"]], failed: ["which file?", "exit 1"] } });
	});

	test("text and lists of text need no type", async () => {
		const pass = await passes('const build = agent("w", "Build it.");\nfunction flow(goal) { return build(goal, "x"); }');
		expect(wantedOf(pass(["a", "b"]))[0]?.inputs).toEqual([["a", "b"], "x"]);
	});

	test("a missing or surplus input is an error that names the agent", async () => {
		const head = 'const build = agent<(a: string, b: string) => string>("w", "Build it.");\n';
		const missing = (await passes(`${head}function flow() { return build("a"); }`))(null);
		expect(missing).toEqual({ kind: "threw", error: 'agent "w" was called without its input `b`', keys: [] });
		const surplus = (await passes(`${head}function flow() { return build("a", "b", "c"); }`))(null);
		expect(surplus.kind === "threw" && surplus.error).toContain("called with 3 inputs; its type names 2");
	});

	test("a call with types survives the log", async () => {
		const pass = await passes(
			`${SLICE}const build = agent<(slice: Slice) => Slice>("w", "Build it.");\nfunction flow(goal: Slice) { return build(goal); }`,
		);
		const [call] = wantedOf(pass({ file: "a.ts", level: "low" }));
		if (call === undefined) throw new Error("no call was made");
		const dir = join(scratch, "flow-1");
		Journal.begin(dir, "", null).add({ kind: "called", n: 1, key: "k", call });
		expect(Journal.open(dir).state.rows.get("k")?.call).toEqual(call);
	});
});

describe("the goal's type", () => {
	const typed = compiled(`${SLICE}function flow(goal: Slice[]) { return goal; }`).goal;

	test("a goal of the declared type is accepted, any other is refused", () => {
		expect(goalProblem(typed, [{ file: "a.ts", level: "low" }])).toBeUndefined();
		expect(goalProblem(typed, [{ file: "a.ts", level: "middle" }])).toContain("does not have the type");
		expect(goalProblem(typed, [{ level: "low" }])).toContain("file");
		expect(goalProblem(typed, null)).toContain("called without one");
	});

	test("an object without a declared type is refused, text and lists of text are not", () => {
		const { goal } = compiled("const flow = (goal) => goal;");
		expect(goalProblem(goal, { file: "a.ts" })).toContain("function flow(goal: Goal)");
		expect(goalProblem(goal, [["a"], [{ file: "a.ts" }]])).toContain("function flow(goal: Goal)");
		expect(goalProblem(goal, ["a", "b"])).toBeUndefined();
		expect(goalProblem(goal, null)).toBeUndefined();
	});

	test("an optional goal may be left out", () => {
		expect(goalProblem(compiled(`${SLICE}function flow(goal?: Slice) { return goal; }`).goal, null)).toBeUndefined();
	});
});

describe("refused flow files", () => {
	const flow = "\nfunction flow() { return null; }";
	const typed = (type: string): string => `agent<(input: ${type}) => string>("w", "t");${flow}`;

	test.each([
		["an unknown type", typed("Missing"), "line 1: there is no `type Missing"],
		["an interface", `interface Slice { file: string }\n${typed("Slice")}`, "line 2: there is no `type Slice"],
		["a type that contains itself", `type Tree = { children: Tree[] };\n${typed("Tree")}`, "`Tree` contains itself"],
		["a generic type", `type Box<T> = { value: T };\n${typed("Box<string>")}`, "`Box<…>`"],
		["any", typed("any"), "cannot be described"],
		["a method", typed("{ run(): string }"), "holds only fields"],
		["a type that is no function type", `agent<string>("w", "t");${flow}`, "function type"],
		["an input without a type", `agent<(input) => string>("w", "t");${flow}`, "plain names with a type"],
		["spread arguments", `const args = ["w", "t"];\nagent<(input: string) => string>(...args);${flow}`, "line 2: agent takes its role"],
		["a result that may be null", `agent<() => string | null>("w", "t");${flow}`, "cannot return `null`"],
		["a result with its own error field", `type R = { error: string };\nagent<() => R | string>("w", "t");${flow}`, "no field `error`"],
		["a result with free field names", `agent<() => Record<string, string>>("w", "t");${flow}`, "free field names"],
		["an import", `import { x } from "./x.ts";${flow}`, "no `import` statements"],
		["an export", "export function flow() { return null; }", "exports nothing"],
		["no flow", "const other = 1;", "defines no `function flow(goal)`"],
		["broken code", "function flow( {", "not valid TypeScript"],
	])("%s", (_name, source, problem) => {
		expect(problemsOf(source).join("\n")).toContain(problem);
	});
});

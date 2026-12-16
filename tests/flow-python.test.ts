import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const skill = fileURLToPath(new URL("../skills/omp-subagent-ng/", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "flow-python-"));
for (const file of ["flow.py", "presets.py"]) copyFileSync(join(skill, file), join(scratch, file));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Reply =
	| { readonly kind: "ok" }
	| { readonly kind: "refused"; readonly text: string }
	| { readonly kind: "string"; readonly text: string }
	| { readonly kind: "raise"; readonly text: string };
type Step = {
	readonly fn: string;
	readonly args?: readonly unknown[];
	readonly opts?: { readonly noEscape?: boolean; readonly inputs?: Record<string, unknown> };
	readonly closure?: unknown;
	readonly reply?: Reply;
};
type Outcome = {
	readonly calls: unknown[];
	readonly printed: string[];
	readonly error: { readonly type: string; readonly message: string } | null;
	readonly result: unknown;
};
type Report = { readonly names: string[]; readonly modules: string[]; readonly steps: Outcome[] };

const DRIVER = `
import asyncio, builtins, contextlib, io, json, os, sys

path = sys.argv[1]
steps = json.loads(sys.stdin.read())
calls = []
reply = {"kind": "ok"}


class Tool:
    async def flow(self, args):
        calls.append(json.loads(json.dumps(args)))
        if reply["kind"] == "raise":
            raise OSError(reply["text"])
        if reply["kind"] == "string":
            return reply["text"]
        if reply["kind"] == "refused":
            return {"text": reply["text"], "details": {"accepted": False}, "hasError": True}
        keys = args.get("keys") or []
        values = {key: {"of": key} for key in keys}
        return {"text": f"verdict {args['op']} {len(calls)}", "details": {"accepted": True, "values": values}}


ns = {"__builtins__": builtins, "__name__": "__main__", "__file__": path, "tool": Tool()}
before = set(ns)
with open(path, encoding="utf-8") as source:
    code = compile(source.read(), path, "exec")
exec(code, ns)
here = os.path.dirname(path)
report = {
    "names": sorted(set(ns) - before),
    "modules": sorted(
        name
        for name, module in list(sys.modules.items())
        if getattr(module, "__file__", None) and os.path.dirname(os.path.abspath(module.__file__)) == here
    ),
    "steps": [],
}
flow = ns["flow"]


def target(name):
    found = flow
    for part in name.split("."):
        found = getattr(found, part)
    return found


async def main():
    global reply
    for step in steps:
        calls.clear()
        reply = step.get("reply", {"kind": "ok"})
        args = list(step.get("args", []))
        if "closure" in step:
            args.append(lambda value=step["closure"]: value)
        kwargs = {"no_escape" if key == "noEscape" else key: value for key, value in step.get("opts", {}).items()}
        out = io.StringIO()
        outcome = {"error": None, "result": None}
        try:
            with contextlib.redirect_stdout(out):
                result = target(step["fn"])(*args, **kwargs)
                if asyncio.iscoroutine(result):
                    result = await result
            outcome["result"] = result
        except Exception as error:
            outcome["error"] = {"type": type(error).__name__, "message": str(error)}
        outcome["calls"] = list(calls)
        outcome["printed"] = out.getvalue().splitlines()
        report["steps"].append(outcome)


asyncio.run(main())
print(json.dumps(report))
`;

const NON_FINITE: Readonly<Record<string, string>> = { '"<NaN>"': "NaN", '"<Infinity>"': "Infinity", '"<-Infinity>"': "-Infinity" };

function runPython(steps: readonly Step[]): Report {
	let stdin = JSON.stringify(steps);
	for (const [marker, literal] of Object.entries(NON_FINITE)) stdin = stdin.replaceAll(marker, literal);
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env))
		if (value !== undefined && key !== "PYTHONDONTWRITEBYTECODE" && key !== "PYTHONPYCACHEPREFIX") env[key] = value;
	const run = Bun.spawnSync(["python3", "-c", DRIVER, join(scratch, "flow.py")], { stdin: Buffer.from(stdin), env });
	if (run.exitCode !== 0) throw new Error(`python3 exited ${run.exitCode}: ${run.stderr.toString()}`);
	return JSON.parse(run.stdout.toString());
}

function isCallable(value: unknown): value is (...args: unknown[]) => unknown {
	return typeof value === "function";
}

async function runJavaScript(steps: readonly Step[]): Promise<Outcome[]> {
	const calls: unknown[] = [];
	const printed: string[] = [];
	let reply: Reply = { kind: "ok" };
	const tool = {
		flow: async (args: { op: string; keys?: string[] }) => {
			calls.push(JSON.parse(JSON.stringify(args)));
			switch (reply.kind) {
				case "raise":
					throw new Error(reply.text);
				case "string":
					return reply.text;
				case "refused":
					return { text: reply.text, details: { accepted: false }, hasError: true };
				case "ok":
					return {
						text: `verdict ${args.op} ${calls.length}`,
						details: { accepted: true, values: Object.fromEntries((args.keys ?? []).map((key) => [key, { of: key }])) },
					};
			}
		},
	};
	const presetsSource = readFileSync(join(skill, "presets.js"), "utf8");
	const helper = readFileSync(join(skill, "flow.js"), "utf8");
	expect(helper.split("await import(")).toHaveLength(2);
	const imported = async (url: string) => {
		expect(url).toBe(`data:text/javascript,${encodeURIComponent(presetsSource)}`);
		return import(join(skill, "presets.js"));
	};
	const read = async (url: string) => {
		expect(url).toBe("skill://omp-subagent-ng/presets.js");
		return presetsSource;
	};
	const compile = Object.getPrototypeOf(async () => {}).constructor;
	await compile(
		"tool",
		"read",
		"print",
		"imported",
		helper.replace("await import(", "await imported("),
	)(tool, read, (text: string) => printed.push(...text.split("\n")), imported);
	const flow: unknown = Reflect.get(globalThis, "flow");
	const outcomes: Outcome[] = [];
	for (const step of steps) {
		calls.length = 0;
		printed.length = 0;
		reply = step.reply ?? { kind: "ok" };
		const target = step.fn.split(".").reduce<unknown>((found, part) => Reflect.get(Object(found), part), flow);
		if (!isCallable(target)) throw new Error(`flow.${step.fn} is not a function`);
		const args = [...(step.args ?? []), ...(step.opts === undefined ? [] : [step.opts])];
		if ("closure" in step) args.push(() => step.closure);
		let error: Outcome["error"] = null;
		let result: unknown = null;
		try {
			result = (await target(...args)) ?? null;
		} catch (thrown) {
			error = { type: "Error", message: thrown instanceof Error ? thrown.message : String(thrown) };
		}
		outcomes.push({ calls: [...calls], printed: [...printed], error, result });
	}
	Reflect.deleteProperty(globalThis, "flow");
	return outcomes;
}

function semantic(outcome: Outcome) {
	const calls = outcome.calls.map((call) => {
		const { value, ...rest } = Object(call);
		return JSON.stringify(typeof value === "string" ? { ...rest, value: JSON.parse(value) } : rest);
	});
	return { calls, printed: outcome.printed, error: outcome.error?.message ?? null, result: JSON.stringify(outcome.result) };
}

const BOXES = { work: { agent: "flow:worker", brief: "Do {{issue}}", in: { issue: "input.issue" }, out: { type: "object" } } };
const SPEC = { boxes: BOXES, inputs: { issue: "#7", slices: ["a"] }, noEscape: true };

const SHARED: readonly Step[] = [
	{ fn: "define", args: [BOXES] },
	{ fn: "define", args: [BOXES], opts: { noEscape: true } },
	{ fn: "define", args: [BOXES], opts: { noEscape: false } },
	{ fn: "supply", args: ["issue", "plain text"] },
	{ fn: "supply", args: ["issue", { n: [1, null, true, 2.5], s: "é\n" }] },
	{ fn: "use", args: [SPEC] },
	{ fn: "use", args: [SPEC], opts: { noEscape: false, inputs: { slices: ["b"], extra: 0 } } },
	{ fn: "use", args: [BOXES] },
	{ fn: "execute", args: [SPEC] },
	{ fn: "execute", args: [{ boxes: BOXES, inputs: {} }], opts: { inputs: {} } },
	{ fn: "execute", args: [BOXES], opts: { inputs: { issue: "#8" }, noEscape: true } },
	{ fn: "execute", args: [{ boxes: BOXES, noEscape: true }], opts: { noEscape: false } },
	{ fn: "run" },
	{ fn: "stop" },
	{ fn: "stop", args: ["enough"] },
	{ fn: "status" },
	{ fn: "retract", args: ["work#0", "work#1"] },
	{ fn: "keep" },
	{ fn: "retry", args: ["work#0"] },
	{ fn: "answer", args: ["work#0", "use /v2"] },
	{ fn: "tell", args: ["work", "CI failures in your slice"], closure: ["FAIL a"] },
	{ fn: "tell", args: [["work#0", "work#1"], "CI failures in your slice"], closure: { n: 1 } },
	{ fn: "agree", args: ["work#0"] },
	{ fn: "disagree", args: ["work#0", "too big"] },
	{ fn: "value", args: ["work"] },
	{ fn: "presets.swarm", args: [{ model: "task:low" }, { name: "api", brief: "x" }] },
	{
		fn: "presets.loop",
		args: [
			{ over: "input.items[]", check: { command: "true" } },
			{ name: "red", brief: "x" },
		],
	},
	{ fn: "merge", args: [SPEC, { other: { command: "true" } }] },
	{ fn: "run", reply: { kind: "refused", text: "refused: nothing is defined" } },
	{ fn: "value", args: ["nope"], reply: { kind: "refused", text: "refused: nope: no value is stored under this key" } },
	{ fn: "status", reply: { kind: "string", text: "flow not running" } },
];

describe("flow.py", () => {
	const shared = runPython(SHARED);

	test("loading it leaves only `flow` in the namespace and registers no module of the skill", () => {
		expect(shared.names).toEqual(["flow"]);
		expect(shared.modules).toEqual([]);
	});

	test("loading and using it without -B writes no bytecode beside it", () => {
		expect(existsSync(join(scratch, "__pycache__"))).toBe(false);
		expect(readdirSync(scratch).sort()).toEqual(["flow.py", "presets.py"]);
	});

	test("the same calls send the flow tool the same arguments, print the same verdicts and throw the same refusals as flow.js", async () => {
		const javascript = await runJavaScript(SHARED);
		expect(shared.steps.map(semantic)).toEqual(javascript.map(semantic));
	});

	test("a refusal raises RuntimeError with the verdict and prints nothing; a string result is the verdict", () => {
		const [refused, missing, plain] = shared.steps.slice(-3);
		expect(refused?.error).toEqual({ type: "RuntimeError", message: "refused: nothing is defined" });
		expect(refused?.printed).toEqual([]);
		expect(missing?.error).toEqual({ type: "RuntimeError", message: "refused: nope: no value is stored under this key" });
		expect(plain?.error).toBeNull();
		expect(plain?.printed).toEqual(["flow not running"]);
	});

	test("an exception of the tool itself propagates as it is", () => {
		const [raised] = runPython([{ fn: "status", reply: { kind: "raise", text: "bridge down" } }]).steps;
		expect(raised?.error).toEqual({ type: "OSError", message: "bridge down" });
	});

	test("NaN or ±Infinity anywhere in the arguments raises ValueError before the tool is called", () => {
		const steps: Step[] = [
			{ fn: "supply", args: ["x", "<NaN>"] },
			{ fn: "answer", args: ["work#0", { n: ["<Infinity>"] }] },
			{ fn: "define", args: [{ work: { command: "true", bound: "<NaN>" } }] },
			{ fn: "use", args: [{ boxes: BOXES, inputs: { issue: "#7", score: "<-Infinity>" } }] },
			{ fn: "use", args: [BOXES], opts: { inputs: { issue: "#7", score: "<NaN>" } } },
			{ fn: "execute", args: [BOXES], opts: { inputs: { score: "<Infinity>" } } },
			{ fn: "execute", args: [{ work: { command: "true", bound: "<Infinity>" } }] },
			{ fn: "tell", args: ["work", "scores"], closure: ["<NaN>"] },
			{ fn: "merge", args: [{ boxes: {}, inputs: { score: "<NaN>" } }] },
			{
				fn: "merge",
				args: [
					{ boxes: {}, inputs: { a: 1 } },
					{ boxes: {}, inputs: { b: { c: "<-Infinity>" } } },
				],
			},
		];
		for (const outcome of runPython(steps).steps) {
			expect(outcome.error?.type).toBe("ValueError");
			expect(outcome.calls).toEqual([]);
			expect(outcome.printed).toEqual([]);
		}
	});

	test("tell refuses a blank note, a value that is not callable and a closure that returns None, sending nothing", () => {
		const steps: Step[] = [
			{ fn: "tell", args: ["work", "  "], closure: 1 },
			{ fn: "tell", args: ["work", "note", 1] },
			{ fn: "tell", args: ["work", "note"], closure: null },
		];
		const outcomes = runPython(steps).steps;
		expect(outcomes.map((outcome) => [outcome.error?.type, outcome.calls])).toEqual([
			["ValueError", []],
			["TypeError", []],
			["ValueError", []],
		]);
	});

	test("the helper and the presets parse as Python 3.12", () => {
		const check =
			"import ast, sys\nfor path in sys.argv[1:]:\n    ast.parse(open(path, encoding='utf-8').read(), path, feature_version=(3, 12))";
		const run = Bun.spawnSync(["python3", "-B", "-c", check, join(skill, "flow.py"), join(skill, "presets.py")]);
		expect(run.stderr.toString()).toBe("");
		expect(run.exitCode).toBe(0);
	});
});

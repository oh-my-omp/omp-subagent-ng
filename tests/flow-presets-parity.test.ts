import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const casesPath = fileURLToPath(new URL("./flow-presets-cases.json", import.meta.url));
const presetsPath = fileURLToPath(new URL("../skills/omp-subagent-ng/presets.py", import.meta.url));

type Preset = "swarm" | "loop" | "merge";
type Case = { readonly name: string; readonly preset: Preset; readonly args: unknown[] };
const presets: Record<Preset, (...args: unknown[]) => unknown> = await import(
	new URL("../skills/omp-subagent-ng/presets.js", import.meta.url).href
);
type Outcome = { readonly spec: string } | { readonly error: string };
type PythonOutcome = { readonly spec: unknown } | { readonly error: string; readonly type: string };

const cases: Case[] = JSON.parse(readFileSync(casesPath, "utf8"));

function javascript(each: Case): Outcome {
	try {
		return { spec: JSON.stringify(presets[each.preset](...each.args)) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

const RUNNER = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("presets_under_test", sys.argv[1])
presets = importlib.util.module_from_spec(spec)
spec.loader.exec_module(presets)
with open(sys.argv[2], encoding="utf-8") as source:
    cases = json.load(source)
outcomes = []
for case in cases:
    try:
        outcomes.append({"spec": getattr(presets, case["preset"])(*case["args"])})
    except Exception as error:
        outcomes.append({"error": str(error), "type": type(error).__name__})
print(json.dumps(outcomes))
`;

function python(): PythonOutcome[] {
	const run = Bun.spawnSync(["python3", "-B", "-c", RUNNER, presetsPath, casesPath]);
	if (run.exitCode !== 0) throw new Error(`python3 exited ${run.exitCode}: ${run.stderr.toString()}`);
	return JSON.parse(run.stdout.toString());
}

describe("the Python presets", () => {
	const outcomes = python();

	test("answer every case of the table", () => {
		expect(outcomes).toHaveLength(cases.length);
	});

	test.each(cases.map((each, index) => [each.name, index] as const))("%s: same spec or same error text as presets.js", (_, index) => {
		const each = cases[index];
		const outcome = outcomes[index];
		if (each === undefined || outcome === undefined) throw new Error(`case ${index} is missing`);
		const actual: Outcome = "error" in outcome ? { error: outcome.error } : { spec: JSON.stringify(outcome.spec) };
		expect(actual).toEqual(javascript(each));
		if ("error" in outcome) expect(outcome.type).toBe("ValueError");
	});
});

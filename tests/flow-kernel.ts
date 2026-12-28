import { passOf } from "../extensions/flow/journal.ts";
import type { KernelPorts } from "../extensions/flow/js-kernel.ts";
import { type Json, type Known, loadCode, PASS_TOOL } from "../extensions/flow/kernel.ts";
import { compileFlow } from "../extensions/flow/types.ts";

type PassTool = (args: { goal: Json; results: Readonly<Record<string, Known>> }) => unknown;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

export function inProcessKernel(): KernelPorts {
	const tools = new Map<string, PassTool>();
	return {
		load: async (source) => {
			const compiled = compileFlow(source);
			if (!compiled.ok) return compiled.problems.join("\n");
			await new AsyncFunction("tool", loadCode(compiled.code))((run: PassTool, { name }: { name: string }) => tools.set(name, run));
			return undefined;
		},
		pass: async (goal, results) => {
			const run = tools.get(PASS_TOOL);
			return run === undefined ? { kind: "lost" } : { kind: "passed", pass: passOf(run({ goal, results })) };
		},
	};
}

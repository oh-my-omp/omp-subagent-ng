import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const PRELUDE = "omp_subagent_cost";

const PYTHON = `
def _omp_subagent_cost_guard(real):
    import functools
    @functools.wraps(real)
    def completion(prompt, **options):
        _bridge_call("__prelude__", {"name": "${PRELUDE}", "parameters": {"prompt": prompt, **options}})
        return real(prompt, **options)
    return completion
completion = _omp_subagent_cost_guard(completion)
del _omp_subagent_cost_guard
`;

const JAVASCRIPT = `
if (Object.getOwnPropertyDescriptor(globalThis, "__omp_call_tool__")?.get === undefined) {
	let real = globalThis.__omp_call_tool__;
	const guarded = async (name, args, options) => {
		if (name === "__completion__") await globalThis.__omp_prelude__("${PRELUDE}", args);
		return real(name, args, options);
	};
	Object.defineProperty(globalThis, "__omp_call_tool__", {
		configurable: true,
		enumerable: true,
		get: () => guarded,
		set: (value) => {
			if (value !== guarded) real = value;
		},
	});
}
`;

export type CompletionCheck = (parameters: unknown, cell: string | undefined) => Promise<string | undefined>;

export function completionPrelude(check: CompletionCheck): EvalPreludeDefinition {
	return {
		name: PRELUDE,
		documentation: "",
		summary: "",
		javascript: JAVASCRIPT,
		python: PYTHON,
		exports: [],
		approval: "read",
		invoke: async (parameters, context) => {
			const refusal = await check(parameters, context.parentToolCallId);
			if (refusal !== undefined) throw new Error(refusal);
			return { content: [] };
		},
	};
}

export function preludeInstaller(definition: EvalPreludeDefinition): (session: ToolSession) => void {
	const installed = new WeakSet<NonNullable<ToolSession["getEvalPreludes"]>>();
	return (session) => {
		const given = session.getEvalPreludes;
		if (given !== undefined && installed.has(given)) return;
		const withGuard = (): readonly EvalPreludeDefinition[] => [
			...(given?.() ?? []).filter(({ name }) => name !== definition.name),
			definition,
		];
		installed.add(withGuard);
		session.getEvalPreludes = withGuard;
	};
}

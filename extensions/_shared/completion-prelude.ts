import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const python = (name: string): string => `
def _omp_subagent_completion_guard(real):
    import functools
    @functools.wraps(real)
    def completion(prompt, **options):
        _bridge_call("__prelude__", {"name": "${name}", "parameters": {"prompt": prompt, **options}})
        return real(prompt, **options)
    return completion
completion = _omp_subagent_completion_guard(completion)
del _omp_subagent_completion_guard
`;

const javascript = (name: string): string => `
(globalThis.__omp_subagent_completion_checks ??= new Set()).add("${name}");
if (Object.getOwnPropertyDescriptor(globalThis, "__omp_call_tool__")?.get === undefined) {
	let real = globalThis.__omp_call_tool__;
	const guarded = async (name, args, options) => {
		if (name === "__completion__") {
			for (const check of globalThis.__omp_subagent_completion_checks) await globalThis.__omp_prelude__(check, args);
		}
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

export function completionPrelude(name: string, check: CompletionCheck, onLoad: () => void = () => {}): EvalPreludeDefinition {
	return {
		name,
		documentation: "",
		summary: "",
		get javascript() {
			onLoad();
			return javascript(name);
		},
		get python() {
			onLoad();
			return python(name);
		},
		exports: [],
		approval: "read",
		invoke: async (parameters, context) => {
			const refusal = await check(parameters, context.parentToolCallId);
			if (refusal !== undefined) throw new Error(refusal);
			return { content: [] };
		},
	};
}

export type PreludeInstall = "installed" | "unsupported";

export function preludeInstaller(definition: EvalPreludeDefinition): (session: ToolSession) => PreludeInstall {
	const installed = new WeakSet<NonNullable<ToolSession["getEvalPreludes"]>>();
	return (session) => {
		const given = session.getEvalPreludes;
		if (given === undefined) return "unsupported";
		if (installed.has(given)) return "installed";
		const withGuard = (): readonly EvalPreludeDefinition[] => [...given().filter(({ name }) => name !== definition.name), definition];
		installed.add(withGuard);
		session.getEvalPreludes = withGuard;
		return "installed";
	};
}

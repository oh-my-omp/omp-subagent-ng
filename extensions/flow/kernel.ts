export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export type Schema = { readonly [key: string]: Json };

export type AgentTypes = {
	readonly inputs: readonly { readonly name: string; readonly optional: boolean; readonly schema: Schema }[];
	readonly result: Schema;
};

export type AgentOptions = { readonly model?: string; readonly prepare?: string };

export type Call =
	| {
			readonly kind: "agent";
			readonly role: string;
			readonly task: string;
			readonly model: string | null;
			readonly prepare: string | null;
			readonly inputs: readonly Json[];
			readonly types: AgentTypes | null;
	  }
	| { readonly kind: "sh"; readonly command: string };

export type Known = { readonly kind: "value"; readonly value: Json } | { readonly kind: "error"; readonly error: string };

export type Pass =
	| { readonly kind: "waiting"; readonly wanted: readonly { readonly key: string; readonly call: Call }[] }
	| { readonly kind: "done"; readonly value: Json }
	| { readonly kind: "threw"; readonly error: string; readonly keys: readonly string[] };

export type FlowFunction = (goal: Json) => unknown;

export type FlowLibrary = {
	readonly agent: (role: string, task: string, options?: AgentOptions, types?: AgentTypes) => (...inputs: unknown[]) => Json;
	readonly sh: (command: string) => Json;
	readonly pass: (flow: unknown, goal: Json, results: Readonly<Record<string, Known>>) => Pass;
};

export const PASS_TOOL = "omp_flow_pass";

export function flowLibrary(): FlowLibrary {
	const STOP = Symbol("a call has no result yet");
	const nativeMap = Array.prototype.map;
	const origins = new WeakMap<object, string[]>();
	let results: Readonly<Record<string, Known>> = {};
	let wanted = new Map<string, Call>();
	let seen = new Map<string, number>();
	let place = "";
	let stopped = false;
	let passing = false;

	const stop = (): never => {
		stopped = true;
		throw STOP;
	};
	const waiting = (): Pass => ({ kind: "waiting", wanted: Array.from(wanted, ([key, call]) => ({ key, call })) });
	const next = (counts: Map<string, number>, name: string): number => {
		const count = (counts.get(name) ?? 0) + 1;
		counts.set(name, count);
		return count;
	};
	const keysOf = (error: unknown): string[] => (typeof error === "object" && error !== null ? (origins.get(error) ?? []) : []);
	const plain = (value: unknown): Json => {
		const text = JSON.stringify(value);
		return text === undefined ? null : JSON.parse(text);
	};
	const holdsObject = (value: Json): boolean =>
		typeof value === "object" && value !== null && (!Array.isArray(value) || value.some(holdsObject));
	const checkInputs = (role: string, inputs: readonly Json[], types: AgentTypes | undefined): void => {
		if (types === undefined) {
			const at = inputs.findIndex(holdsObject);
			if (at < 0) return;
			throw new Error(
				`input ${at + 1} of agent "${role}" is or holds an object, and the agent has no type; write \`type Input = { … }\` and \`agent<(input: Input) => Result>("${role}", …)\``,
			);
		}
		const missing = types.inputs.find((input, index) => index >= inputs.length && !input.optional);
		if (missing !== undefined) throw new Error(`agent "${role}" was called without its input \`${missing.name}\``);
		if (inputs.length > types.inputs.length)
			throw new Error(`agent "${role}" was called with ${inputs.length} inputs; its type names ${types.inputs.length}`);
	};
	const ask = (call: Call): Json => {
		if (!passing) throw new Error("agents and sh() run only inside flow(goal), not while the file loads");
		if (stopped) throw STOP;
		const same = `${place}:${Bun.hash(JSON.stringify(call)).toString(36)}`;
		const key = `${same}#${next(seen, same)}`;
		const known = results[key];
		if (known === undefined) {
			wanted.set(key, call);
			return stop();
		}
		if (known.kind === "value") return known.value;
		if (call.kind === "agent") return { error: known.error };
		const error = new Error(known.error);
		origins.set(error, [key]);
		throw error;
	};
	function map(this: unknown[], step: (value: unknown, index: number, all: unknown[]) => unknown, self?: unknown): unknown[] {
		if (stopped) throw STOP;
		const outer = place;
		const failures: unknown[] = [];
		let waiting = false;
		const out = nativeMap.call(this, (value, index, all) => {
			place = `${outer}/${index}`;
			try {
				return step.call(self, value, index, all);
			} catch (error) {
				if (!stopped) failures.push(error);
				return undefined;
			} finally {
				place = outer;
				if (stopped) waiting = true;
				stopped = false;
			}
		});
		if (waiting) return stop();
		if (failures.length === 0) return out;
		const first = failures[0];
		if (typeof first === "object" && first !== null) origins.set(first, failures.flatMap(keysOf));
		throw first;
	}

	return {
		agent: (role, task, options = {}, types) => {
			for (const key of Object.keys(options))
				if (key !== "model" && key !== "prepare")
					throw new Error(`agent(): unknown option \`${key}\`; there are \`model\` and \`prepare\``);
			if (typeof role !== "string" || typeof task !== "string") throw new Error("agent(role, task) takes the agent's name and its task");
			return (...given) => {
				while (given.length > 0 && given.at(-1) === undefined) given.pop();
				const inputs = given.flatMap((input) => [plain(input)]);
				checkInputs(role, inputs, types);
				return ask({
					kind: "agent",
					role,
					task,
					model: options.model ?? null,
					prepare: options.prepare ?? null,
					inputs,
					types: types ?? null,
				});
			};
		},
		sh: (command) => {
			if (typeof command !== "string" || command.trim() === "") throw new Error("sh(command) takes one command line");
			return ask({ kind: "sh", command });
		},
		pass: (flow, goal, known) => {
			if (typeof flow !== "function") return { kind: "threw", error: "the file defines no `function flow(goal)`", keys: [] };
			results = known;
			wanted = new Map();
			seen = new Map();
			place = "";
			stopped = false;
			passing = true;
			Object.defineProperty(Array.prototype, "map", { value: map, configurable: true, writable: true, enumerable: false });
			try {
				const value: unknown = flow(goal);
				if (value instanceof Promise) {
					value.catch(() => {});
					return { kind: "threw", error: "`flow` is async; write it as an ordinary function, whose calls return their results", keys: [] };
				}
				if (stopped) return waiting();
				return { kind: "done", value: plain(value) };
			} catch (error) {
				if (stopped) return waiting();
				return { kind: "threw", error: error instanceof Error ? error.message : String(error), keys: keysOf(error) };
			} finally {
				passing = false;
				Object.defineProperty(Array.prototype, "map", { value: nativeMap, configurable: true, writable: true, enumerable: false });
			}
		},
	};
}

export const loadCode = (source: string): string =>
	[
		"await (async () => {",
		`const { agent, sh, pass } = (${flowLibrary.toString()})();`,
		"const flow = await (async (agent, sh) => {",
		source,
		';return typeof flow === "function" ? flow : undefined;',
		"})(agent, sh);",
		`tool(({ goal, results }) => pass(flow, goal, results), { name: ${JSON.stringify(PASS_TOOL)} });`,
		"})();",
	].join("\n");

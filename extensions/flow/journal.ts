import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { Call, Json, Known, Pass } from "./kernel.ts";

export const jsonSchema = z.unknown().transform((value): Json => JSON.parse(JSON.stringify(value ?? null)));

const typesSchema = z.object({
	inputs: z.array(z.object({ name: z.string(), optional: z.boolean(), schema: z.record(z.string(), jsonSchema) })),
	result: z.record(z.string(), jsonSchema),
});

const callSchema = z.union([
	z.object({
		kind: z.literal("agent"),
		role: z.string(),
		task: z.string(),
		model: z.string().nullable(),
		prepare: z.string().nullable(),
		inputs: z.array(jsonSchema),
		types: typesSchema.nullable(),
	}),
	z.object({ kind: z.literal("sh"), command: z.string() }),
]);

const knownSchema = z.union([
	z.object({ kind: z.literal("value"), value: jsonSchema }),
	z.object({ kind: z.literal("error"), error: z.string() }),
]);

const passSchema = z.union([
	z.object({ kind: z.literal("waiting"), wanted: z.array(z.object({ key: z.string(), call: callSchema })) }),
	z.object({ kind: z.literal("done"), value: jsonSchema }),
	z.object({ kind: z.literal("threw"), error: z.string(), keys: z.array(z.string()) }),
]);

export const passOf = (value: unknown): Pass => passSchema.parse(value);

const entrySchema = z.union([
	z.object({ kind: z.literal("begun"), goal: jsonSchema }),
	z.object({ kind: z.literal("called"), n: z.number(), key: z.string(), call: callSchema }),
	z.object({ kind: z.literal("spawned"), n: z.number(), session: z.string() }),
	z.object({ kind: z.literal("settled"), n: z.number(), known: knownSchema }),
	z.object({ kind: z.literal("stopped"), reason: z.string() }),
	z.object({ kind: z.literal("continued") }),
	z.object({ kind: z.literal("threw"), error: z.string(), keys: z.array(z.string()) }),
	z.object({ kind: z.literal("done"), value: jsonSchema }),
]);

export type Entry =
	| { readonly kind: "begun"; readonly goal: Json }
	| { readonly kind: "called"; readonly n: number; readonly key: string; readonly call: Call }
	| { readonly kind: "spawned"; readonly n: number; readonly session: string }
	| { readonly kind: "settled"; readonly n: number; readonly known: Known }
	| { readonly kind: "stopped"; readonly reason: string }
	| { readonly kind: "continued" }
	| { readonly kind: "threw"; readonly error: string; readonly keys: readonly string[] }
	| { readonly kind: "done"; readonly value: Json };

export type Row = {
	readonly n: number;
	readonly key: string;
	readonly call: Call;
	readonly session: string | undefined;
	readonly known: Known | undefined;
};

export type Phase =
	| { readonly kind: "running" }
	| { readonly kind: "stopped"; readonly reason: string }
	| { readonly kind: "threw"; readonly error: string; readonly keys: readonly string[] }
	| { readonly kind: "done"; readonly value: Json };

export type State = {
	readonly goal: Json;
	readonly rows: ReadonlyMap<string, Row>;
	readonly calls: number;
	readonly phase: Phase;
};

const EMPTY: State = { goal: null, rows: new Map(), calls: 0, phase: { kind: "running" } };

const rowAt = (state: State, n: number): Row | undefined => [...state.rows.values()].find((row) => row.n === n);

function withRow(state: State, row: Row): State {
	return { ...state, rows: new Map(state.rows).set(row.key, row) };
}

function retried(state: State): State {
	if (state.phase.kind !== "threw") return state;
	const { keys } = state.phase;
	const again = (row: Row): boolean => row.known?.kind === "error" && (keys.length === 0 || keys.includes(row.key));
	return { ...state, rows: new Map([...state.rows].filter(([, row]) => !again(row))) };
}

export function reduce(state: State, entry: Entry): State {
	switch (entry.kind) {
		case "begun":
			return { ...EMPTY, goal: entry.goal };
		case "called":
			return {
				...withRow(state, { n: entry.n, key: entry.key, call: entry.call, session: undefined, known: undefined }),
				calls: Math.max(state.calls, entry.n),
			};
		case "spawned": {
			const row = rowAt(state, entry.n);
			return row === undefined ? state : withRow(state, { ...row, session: entry.session });
		}
		case "settled": {
			const row = rowAt(state, entry.n);
			return row === undefined ? state : withRow(state, { ...row, known: entry.known });
		}
		case "stopped":
			return { ...state, phase: { kind: "stopped", reason: entry.reason } };
		case "continued":
			return { ...retried(state), phase: { kind: "running" } };
		case "threw":
			return { ...state, phase: { kind: "threw", error: entry.error, keys: entry.keys } };
		case "done":
			return { ...state, phase: { kind: "done", value: entry.value } };
		default: {
			const unreachable: never = entry;
			return unreachable;
		}
	}
}

export const resultsOf = (state: State): Record<string, Known> =>
	Object.fromEntries([...state.rows.values()].flatMap((row) => (row.known === undefined ? [] : [[row.key, row.known]])));

function readLog(dir: string): { readonly state: State; readonly whole: string; readonly cut: boolean } {
	const lines = fs.readFileSync(path.join(dir, "log.jsonl"), "utf8").split("\n");
	const cut = lines.pop() !== "";
	let state = EMPTY;
	for (const line of lines) state = reduce(state, entrySchema.parse(JSON.parse(line)));
	return { state, whole: lines.map((line) => `${line}\n`).join(""), cut };
}

export const peekRun = (dir: string): { readonly state: State; readonly source: string } => ({
	state: readLog(dir).state,
	source: fs.readFileSync(path.join(dir, "flow.ts"), "utf8"),
});

export class Journal {
	#state: State;
	readonly dir: string;

	private constructor(dir: string, state: State) {
		this.dir = dir;
		this.#state = state;
	}

	static begin(dir: string, source: string, goal: Json): Journal {
		fs.mkdirSync(dir, { recursive: true });
		const journal = new Journal(dir, EMPTY);
		journal.replaceSource(source);
		journal.add({ kind: "begun", goal });
		return journal;
	}

	static open(dir: string): Journal {
		const { state, whole, cut } = readLog(dir);
		if (cut) fs.writeFileSync(path.join(dir, "log.jsonl"), whole);
		return new Journal(dir, state);
	}

	get state(): State {
		return this.#state;
	}

	get logFile(): string {
		return path.join(this.dir, "log.jsonl");
	}

	get source(): string {
		return fs.readFileSync(path.join(this.dir, "flow.ts"), "utf8");
	}

	replaceSource(source: string): void {
		fs.writeFileSync(path.join(this.dir, "flow.ts"), source);
	}

	add(entry: Entry): void {
		fs.appendFileSync(this.logFile, `${JSON.stringify(entry)}\n`);
		this.#state = reduce(this.#state, entry);
	}
}

const RUN_DIR = /^flow-(\d+)$/;

const runsIn = (artifactsDir: string): number[] =>
	fs.existsSync(artifactsDir)
		? fs
				.readdirSync(artifactsDir)
				.flatMap((name) => {
					const n = RUN_DIR.exec(name)?.[1];
					return n !== undefined && fs.existsSync(path.join(artifactsDir, name, "log.jsonl")) ? [Number(n)] : [];
				})
				.sort((a, b) => a - b)
		: [];

export function latestRun(artifactsDir: string): string | undefined {
	const last = runsIn(artifactsDir).at(-1);
	return last === undefined ? undefined : path.join(artifactsDir, `flow-${last}`);
}

export const newRun = (artifactsDir: string): string => path.join(artifactsDir, `flow-${(runsIn(artifactsDir).at(-1) ?? 0) + 1}`);

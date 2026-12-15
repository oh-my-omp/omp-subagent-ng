import { type Box, isArray, isObject, type Json, type Ref } from "./defs.ts";
import {
	answerKey,
	type Continuation,
	childKey,
	type Earlier,
	type Item,
	isFanned,
	itemKey,
	markOf,
	nextChain,
	type State,
} from "./state.ts";

export type Firing = {
	readonly key: string;
	readonly box: string;
	readonly attempt: number;
	readonly inputs: Readonly<Record<string, Json>>;
	readonly continuation: Continuation | null;
	readonly earlier: Earlier | undefined;
	readonly depth: number;
	readonly chain: number;
};

export type Unpaired = { readonly key: string; readonly missing: readonly string[] };

export type Raised = { readonly key: string; readonly type: string; readonly detail: string; readonly handler: string | undefined };

export type Survey = {
	readonly problems: readonly string[];
	readonly stale: readonly string[];
	readonly illegal: readonly string[];
	readonly ready: readonly Firing[];
	readonly held: readonly Firing[];
	readonly running: readonly string[];
	readonly raised: readonly Raised[];
	readonly needs: readonly string[];
	readonly waiting: readonly string[];
	readonly unpaired: readonly Unpaired[];
};

type Path = readonly number[];
type Start = { readonly continuation: Continuation; readonly earlier: Earlier | undefined; readonly depth: number };
type Expected = {
	readonly key: string;
	readonly path: readonly number[];
	readonly inputs: Readonly<Record<string, Json>>;
	readonly start: Start | undefined;
};
type Expansion =
	| { readonly kind: "blocked" }
	| {
			readonly kind: "items";
			readonly fanned: boolean;
			readonly input: string | undefined;
			readonly items: readonly Expected[];
			readonly unpaired: readonly Unpaired[];
			readonly empty: readonly Path[];
	  };
type Resolved = { readonly kind: "value"; readonly value: Json } | { readonly kind: "missing" };
type Leaf = { readonly path: Path; readonly value: Json };
type Spread = { readonly leaves: readonly Leaf[]; readonly empty: readonly Path[] };
type Produced = { readonly kind: "one"; readonly value: Json } | ({ readonly kind: "many" } & Spread) | { readonly kind: "missing" };

const MISSING: Resolved = { kind: "missing" };
const UNPRODUCED: Produced = { kind: "missing" };

function walk(value: Json, path: readonly string[]): Resolved {
	let at = value;
	for (const key of path) {
		if (!isObject(at) || !(key in at)) return MISSING;
		at = at[key] ?? null;
	}
	return { kind: "value", value: at };
}

const pathText = (path: Path): string => path.join(".");

type Column = { readonly input: string; readonly byPath: ReadonlyMap<string, Leaf>; readonly empty: readonly Path[] };

function coverOf(column: Column, path: Path): Leaf | undefined {
	for (let length = path.length; length > 0; length -= 1) {
		const leaf = column.byPath.get(pathText(path.slice(0, length)));
		if (leaf !== undefined) return leaf;
	}
	return undefined;
}

function pair(
	name: string,
	single: Readonly<Record<string, Json>>,
	columns: readonly Column[],
): { items: Expected[]; unpaired: Unpaired[] } {
	const candidates = new Map<string, Path>();
	for (const column of columns) for (const [at, leaf] of column.byPath) if (!candidates.has(at)) candidates.set(at, leaf.path);
	const refined = new Set<string>();
	for (const path of candidates.values())
		for (let length = 1; length < path.length; length += 1) refined.add(pathText(path.slice(0, length)));
	const items: Expected[] = [];
	const unpaired: Unpaired[] = [];
	for (const [at, path] of candidates) {
		if (refined.has(at)) continue;
		const inputs: Record<string, Json> = { ...single };
		const missing: string[] = [];
		let none = false;
		for (const column of columns) {
			const leaf = coverOf(column, path);
			if (leaf !== undefined) inputs[column.input] = leaf.value;
			else if (column.empty.some((empty) => path.length <= empty.length && path.every((index, at) => empty[at] === index))) none = true;
			else missing.push(column.input);
		}
		if (missing.length > 0) unpaired.push({ key: itemKey(name, path), missing });
		else if (!none) items.push({ key: itemKey(name, path), path, inputs, start: undefined });
	}
	return { items, unpaired };
}

const handlersOf = (boxes: Readonly<Record<string, Box>>, box: string, type: string): string[] =>
	Object.entries(boxes)
		.filter(([, candidate]) =>
			Object.values(candidate.inputs).some((ref) => ref.source.kind === "raise" && ref.source.box === box && ref.source.type === type),
		)
		.map(([name]) => name)
		.sort();

export const handlerOf = (boxes: Readonly<Record<string, Box>>, box: string, type: string): string | undefined =>
	handlersOf(boxes, box, type)[0];

export function lint(boxes: Readonly<Record<string, Box>>): string[] {
	const problems: string[] = [];
	for (const [name, box] of Object.entries(boxes)) {
		for (const [input, ref] of Object.entries(box.inputs)) {
			if (ref.source.kind === "input") continue;
			const source = boxes[ref.source.box];
			if (!source) {
				problems.push(`${name}: in.${input} → no box \`${ref.source.box}\``);
				continue;
			}
			if (ref.source.kind === "raise" && !(source.kind === "agent" && source.raises.includes(ref.source.type))) {
				problems.push(`${name}: in.${input} → \`${ref.source.box}\` does not raise \`${ref.source.type}\``);
			}
		}
		for (const target of box.checks?.boxes ?? []) problems.push(...checkProblems(boxes, name, target));
		if (box.kind === "command") continue;
		for (const type of box.raises) {
			const handlers = handlersOf(boxes, name, type);
			if (handlers.length > 1) problems.push(`${name}!${type}: answered by more than one box (${handlers.join(", ")})`);
		}
		if (box.splits > 0 && !isFanned(box)) {
			problems.push(`${name}: \`splits\` needs a \`[]\` input; the parts of a split item take the place of its element`);
		}
		if (box.splits > 0 && Object.values(box.inputs).filter((ref) => ref.multi && ref.source.kind !== "raise").length > 1) {
			problems.push(`${name}: \`splits\` needs exactly one \`[]\` input; a part takes the place of one element, not of a pair`);
		}
		if (box.splits > 0 && box.isolated !== true) {
			problems.push(`${name}: \`splits\` needs \`isolated: true\`; the parts run as isolated forks of the splitting session`);
		}
	}
	const done = new Set<string>();
	const visit = (name: string, trail: readonly string[]): void => {
		if (trail.includes(name)) {
			problems.push(`cycle: ${[...trail.slice(trail.indexOf(name)), name].join(" → ")}`);
			return;
		}
		if (done.has(name)) return;
		for (const ref of Object.values(boxes[name]?.inputs ?? {})) {
			if (ref.source.kind === "box") visit(ref.source.box, [...trail, name]);
		}
		done.add(name);
	};
	for (const name of Object.keys(boxes).sort()) visit(name, []);
	return problems;
}

const mirrored = (boxes: Readonly<Record<string, Box>>, ref: Ref): string | undefined =>
	ref.source.kind === "box" && ref.multi && ref.path.length === 0 && isFanned(boxes[ref.source.box]) ? ref.source.box : undefined;

function mirrors(boxes: Readonly<Record<string, Box>>, name: string, target: string, seen: Set<string>): boolean {
	if (name === target) return true;
	const box = boxes[name];
	if (seen.has(name) || (box?.kind === "agent" && box.splits > 0)) return false;
	seen.add(name);
	return Object.values(box?.inputs ?? {}).some((ref) => {
		const source = mirrored(boxes, ref);
		return source !== undefined && mirrors(boxes, source, target, seen);
	});
}

function reaches(boxes: Readonly<Record<string, Box>>, name: string, target: string, seen: Set<string>): boolean {
	if (seen.has(name)) return false;
	seen.add(name);
	return Object.values(boxes[name]?.inputs ?? {}).some(
		(ref) => ref.source.kind === "box" && (ref.source.box === target || reaches(boxes, ref.source.box, target, seen)),
	);
}

function checkProblems(boxes: Readonly<Record<string, Box>>, name: string, checked: string): string[] {
	const target = boxes[checked];
	const gate = boxes[name];
	if (!target) return [`${name}: checks → no box \`${checked}\``];
	if (target.kind !== "agent") return [`${name}: checks → \`${checked}\` is a command box; only an agent box can be reopened`];
	if (Object.values(target.inputs).some((ref) => ref.source.kind === "raise")) {
		return [`${name}: checks → \`${checked}\` answers raises; its items cannot be reopened`];
	}
	if (!gate || !reaches(boxes, name, checked, new Set())) {
		return [`${name}: checks \`${checked}\` but takes no input from it`];
	}
	if (isFanned(target)) {
		if (gate.kind === "agent" && gate.splits > 0)
			return [`${name}: checks \`${checked}\`, which has many items, so it may not split: its parts' paths name no item of \`${checked}\``];
		const paired = Object.values(gate.inputs).some((ref) => {
			const source = mirrored(boxes, ref);
			return source !== undefined && mirrors(boxes, source, checked, new Set());
		});
		if (!paired) {
			return [`${name}: \`${checked}\` has many items; take \`${checked}[]\` as an input so that each item is checked on its own`];
		}
	}
	return [];
}

export function answerOf(state: State, item: Item): Json | undefined {
	if (item.phase.kind !== "raised") return undefined;
	if (item.answer !== undefined) return item.answer;
	const handler = handlerOf(state.boxes, item.box, item.phase.type);
	if (handler === undefined) return undefined;
	const answer = state.items[answerKey(handler, item.key, item.attempt)];
	return answer?.phase.kind === "done" ? answer.phase.value : undefined;
}

export function survey(state: State): Survey {
	const problems = lint(state.boxes);
	const names = Object.keys(state.boxes).sort();
	const cyclic = problems.some((problem) => problem.startsWith("cycle:"));
	const expansions = new Map<string, Expansion>();
	const needs = new Set<string>();

	const expand = (name: string): Expansion => {
		const known = expansions.get(name);
		if (known) return known;
		const box = state.boxes[name];
		const made: Expansion = box && !cyclic ? expandBox(name, box) : { kind: "blocked" };
		expansions.set(name, made);
		return made;
	};

	const leavesOf = (key: string, path: readonly number[], into: Leaf[]): boolean => {
		const phase = state.items[key]?.phase;
		if (phase?.kind === "done") {
			into.push({ path, value: phase.value });
			return true;
		}
		if (phase?.kind !== "split") return false;
		return phase.parts.every((_part, index) => leavesOf(childKey(key, index), [...path, index], into));
	};

	const resultOf = (name: string): Produced => {
		const expansion = expand(name);
		if (expansion.kind === "blocked") return UNPRODUCED;
		if (expansion.fanned) {
			const leaves: Leaf[] = [];
			for (const expected of expansion.items) if (!leavesOf(expected.key, expected.path, leaves)) return UNPRODUCED;
			return { kind: "many", leaves, empty: expansion.empty };
		}
		const values: Json[] = [];
		for (const expected of expansion.items) {
			const phase = state.items[expected.key]?.phase;
			if (phase?.kind !== "done") return UNPRODUCED;
			values.push(phase.value);
		}
		const only = values[0];
		return only === undefined ? UNPRODUCED : { kind: "one", value: only };
	};

	const resolve = (ref: Ref): Resolved => {
		switch (ref.source.kind) {
			case "input": {
				if (!(ref.source.name in state.inputs)) {
					needs.add(ref.source.name);
					return MISSING;
				}
				return walk(state.inputs[ref.source.name] ?? null, ref.path);
			}
			case "box": {
				const produced = resultOf(ref.source.box);
				switch (produced.kind) {
					case "one":
						return walk(produced.value, ref.path);
					case "many": {
						const values: Json[] = [];
						for (const leaf of produced.leaves) {
							const field = walk(leaf.value, ref.path);
							if (field.kind === "missing") return MISSING;
							values.push(field.value);
						}
						return { kind: "value", value: values };
					}
					case "missing":
						return MISSING;
					default: {
						const unreachable: never = produced;
						return unreachable;
					}
				}
			}
			case "raise":
				return MISSING;
			default: {
				const unreachable: never = ref.source;
				return unreachable;
			}
		}
	};

	const spreadOf = (ref: Ref): Spread | undefined => {
		const produced = ref.source.kind === "box" ? resultOf(ref.source.box) : UNPRODUCED;
		if (produced.kind === "many") {
			if (ref.path.length === 0) return produced;
			const leaves: Leaf[] = [];
			const empty: Path[] = [...produced.empty];
			for (const leaf of produced.leaves) {
				const field = walk(leaf.value, ref.path);
				if (field.kind === "missing" || !isArray(field.value)) return undefined;
				if (field.value.length === 0) empty.push(leaf.path);
				field.value.forEach((value, index) => {
					leaves.push({ path: [...leaf.path, index], value });
				});
			}
			return { leaves, empty };
		}
		const resolved = resolve(ref);
		if (resolved.kind === "missing" || !isArray(resolved.value)) return undefined;
		return {
			leaves: resolved.value.map((value, index) => ({ path: [index], value })),
			empty: resolved.value.length === 0 ? [[]] : [],
		};
	};

	const expandBox = (name: string, box: Box): Expansion => {
		const single: Record<string, Json> = {};
		const fanned: { readonly input: string; readonly ref: Ref }[] = [];
		let port: { readonly input: string; readonly ref: Ref } | undefined;
		for (const [input, ref] of Object.entries(box.inputs)) {
			if (ref.source.kind === "raise") {
				port = { input, ref };
				continue;
			}
			if (ref.multi) {
				fanned.push({ input, ref });
				continue;
			}
			const resolved = resolve(ref);
			if (resolved.kind === "missing") return { kind: "blocked" };
			single[input] = resolved.value;
		}
		if (port !== undefined && port.ref.source.kind === "raise") {
			const { input } = port;
			const { box: sourceBox, type } = port.ref.source;
			const items = Object.values(state.items)
				.filter((item) => item.box === sourceBox && item.phase.kind === "raised" && item.phase.type === type)
				.sort((a, b) => a.key.localeCompare(b.key))
				.map((item): Expected => {
					const phase = item.phase;
					const raise: Json =
						phase.kind === "raised" ? { item: item.key, type: phase.type, detail: phase.detail, handoff: phase.handoff } : null;
					return { key: answerKey(name, item.key, item.attempt), path: [], inputs: { ...single, [input]: raise }, start: undefined };
				});
			return { kind: "items", fanned: false, input: undefined, items, unpaired: [], empty: [] };
		}
		if (fanned.length === 0)
			return {
				kind: "items",
				fanned: false,
				input: undefined,
				items: [{ key: name, path: [], inputs: single, start: undefined }],
				unpaired: [],
				empty: [],
			};
		const columns: Column[] = [];
		for (const { input, ref } of fanned) {
			const spread = spreadOf(ref);
			if (spread === undefined) return { kind: "blocked" };
			columns.push({ input, byPath: new Map(spread.leaves.map((leaf) => [pathText(leaf.path), leaf])), empty: spread.empty });
		}
		const { items, unpaired } = pair(name, single, columns);
		return {
			kind: "items",
			fanned: true,
			input: fanned.length === 1 ? fanned[0]?.input : undefined,
			items,
			unpaired,
			empty: columns.flatMap((column) => column.empty),
		};
	};

	const childrenOf = (item: Item, expected: Expected, input: string | undefined): Expected[] => {
		if (item.phase.kind !== "split" || input === undefined) return [];
		const { parts } = item.phase;
		return parts.map((part, index) => ({
			key: childKey(item.key, index),
			path: [...expected.path, index],
			inputs: { ...expected.inputs, [input]: part },
			start: {
				continuation: { kind: "part", part: index, of: parts.length },
				earlier: item.last,
				depth: item.depth + 1,
			},
		}));
	};

	const ready: Firing[] = [];
	const held: Firing[] = [];
	const raised: Raised[] = [];
	const waiting: string[] = [];
	const unpaired: Unpaired[] = [];
	for (const name of names) {
		const box = state.boxes[name];
		const expansion = expand(name);
		if (!box) continue;
		if (expansion.kind === "blocked") {
			waiting.push(name);
			continue;
		}
		unpaired.push(...expansion.unpaired);
		let inFlight = Object.values(state.items).filter((item) => item.box === name && item.phase.kind === "running").length;
		const queue = [...expansion.items];
		for (let at = 0; at < queue.length; at += 1) {
			const expected = queue[at];
			if (!expected) continue;
			const item = state.items[expected.key];
			let next: Firing | undefined;
			if (!item) {
				next = {
					key: expected.key,
					box: name,
					attempt: 1,
					inputs: expected.inputs,
					continuation: expected.start?.continuation ?? null,
					earlier: expected.start?.earlier,
					depth: expected.start?.depth ?? 0,
					chain: nextChain(undefined),
				};
			} else {
				const again = {
					key: item.key,
					box: name,
					attempt: item.attempt + 1,
					inputs: expected.inputs,
					earlier: item.last,
					depth: item.depth,
					chain: nextChain(item),
				};
				switch (item.phase.kind) {
					case "running":
					case "done":
						break;
					case "split":
						queue.push(...childrenOf(item, expected, expansion.input));
						break;
					case "raised": {
						const answer = answerOf(state, item);
						if (answer === undefined) {
							raised.push({
								key: item.key,
								type: item.phase.type,
								detail: item.phase.detail,
								handler: handlerOf(state.boxes, item.box, item.phase.type),
							});
						} else {
							next = { ...again, continuation: { kind: "answer", answer, previous: item.phase.handoff } };
						}
						break;
					}
					case "reopened":
						next = {
							...again,
							continuation: {
								kind: "check",
								check: item.phase.check,
								output: item.phase.output,
								snapshot: item.phase.snapshot,
								previous: item.phase.handoff,
							},
						};
						break;
					case "failed":
					case "retry":
					case "cancelled":
						next = { ...again, continuation: item.continuation };
						break;
					default: {
						const unreachable: never = item.phase;
						return unreachable;
					}
				}
			}
			if (!next) continue;
			if (box.limit !== undefined && inFlight >= box.limit) {
				held.push(next);
				continue;
			}
			ready.push(next);
			inFlight += 1;
		}
	}

	const stale: string[] = [];
	const illegal: string[] = [];
	const running: string[] = [];
	for (const item of Object.values(state.items)) {
		const box = state.boxes[item.box];
		if (item.phase.kind === "running") running.push(item.key);
		if (!box) illegal.push(item.key);
		else if (item.fingerprint !== markOf(state, box) && ["done", "raised", "split"].includes(item.phase.kind)) stale.push(item.key);
	}
	return {
		problems,
		stale: stale.sort(),
		illegal: illegal.sort(),
		ready,
		held,
		running: running.sort(),
		raised,
		needs: [...needs].sort(),
		waiting,
		unpaired,
	};
}

export function lookup(state: State, key: string): Json | undefined {
	if (key.startsWith("input.")) return state.inputs[key.slice("input.".length)];
	const phase = state.items[key]?.phase;
	if (phase?.kind === "done") return phase.value;
	if (!(key in state.boxes)) return undefined;
	const values = Object.values(state.items)
		.filter((item) => item.box === key && item.phase.kind !== "split")
		.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }))
		.map((item) => (item.phase.kind === "done" ? item.phase.value : null));
	return values.length > 0 ? values : undefined;
}

import type { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";

export type Effort = (typeof THINKING_EFFORTS)[number];

export type Complexity = "A" | "B" | "C";

export type CostedCall = {
	readonly label: string;
	readonly effort: Effort;
	readonly inputChars: number;
	readonly sample: string;
};

export const BUDGET_SETTING = "preflight.budget";

export type CostLimit = {
	readonly tokens: number;
	readonly source: "setting" | "turn" | "goal";
};

export type CostScope = "eval" | "flow";

export type Grader = (calls: readonly CostedCall[]) => Promise<readonly (Complexity | undefined)[]>;

const OUTPUT_UNIT: Readonly<Record<Effort, number>> = {
	minimal: 200,
	low: 300,
	medium: 400,
	high: 600,
	xhigh: 800,
	max: 1_000,
	persistent: 1_000,
};

const MULTIPLIER: Readonly<Record<Complexity, number>> = { A: 100, B: 50, C: 10 };

export const GRADER_DEADLINE_MS = 12_000;

const MAX_GRADED_AHEAD = 400;

const CHARS_PER_TOKEN = 4;
const SAMPLE_CHARS = 600;

export const callCost = (call: CostedCall, complexity: Complexity): number =>
	Math.ceil(call.inputChars / CHARS_PER_TOKEN) + MULTIPLIER[complexity] * OUTPUT_UNIT[call.effort];

export function sampleOf(text: string): string {
	if (text.length <= SAMPLE_CHARS) return text;
	const half = SAMPLE_CHARS / 2;
	return `${text.slice(0, half)} … ${text.slice(-half)}`;
}

type Entry = { readonly call: CostedCall; grade: Complexity | undefined };

type Request = {
	readonly entries: readonly Entry[];
	readonly since: number;
	readonly resolve: (refusal: string | undefined) => void;
	readonly reject: (error: unknown) => void;
};

const costOf = (entries: readonly Entry[], ungraded: Complexity): number =>
	entries.reduce((sum, { call, grade }) => sum + callCost(call, grade ?? ungraded), 0);

const LIMIT_NAME: Readonly<Record<CostLimit["source"], string>> = {
	setting: `\`${BUDGET_SETTING}\``,
	turn: "what is left of this turn's token budget",
	goal: "what is left of the goal's token budget",
};

const RAISE: Readonly<Record<CostLimit["source"], string>> = {
	setting: `ask the user to raise \`${BUDGET_SETTING}\` in the omp-subagent-ng plugin settings`,
	turn: "ask the user to raise the turn's token budget",
	goal: "ask the user to raise the goal's token budget",
};

const REFUSED: Readonly<Record<CostScope, string>> = {
	eval: "This call was not run: it would bring the cost score of this eval cell",
	flow: "This round of `agent()` calls was not started: it would bring the cost score of this flow",
};

const integer = (value: number): string => value.toLocaleString("en-US");

function describeEntries(entries: readonly Entry[]): string[] {
	const groups = new Map<string, { readonly entry: Entry; count: number; tokens: number }>();
	for (const entry of entries) {
		const key = JSON.stringify([entry.call.label, entry.call.effort, entry.grade]);
		const group = groups.get(key) ?? { entry, count: 0, tokens: 0 };
		group.count += 1;
		group.tokens += callCost(entry.call, entry.grade ?? "C");
		groups.set(key, group);
	}
	return Array.from(groups.values(), ({ entry: { call, grade }, count, tokens }) => {
		const complexity = grade ?? "C at the lowest";
		return `- ${integer(count)} × ${call.label}: effort ${call.effort}, complexity ${complexity}, ~${integer(tokens)} tokens`;
	});
}

function refusal(scope: CostScope, admitted: readonly Entry[], entries: readonly Entry[], limit: CostLimit): string {
	const before = costOf(admitted, "C");
	const total = before + costOf(entries, "C");
	const atLeast = [...admitted, ...entries].some(({ grade }) => grade === undefined) ? "at least " : "";
	const divisor = Math.max(1, limit.tokens);
	const score = (Math.ceil((total / divisor) * 100) / 100).toFixed(2);
	const running = (Math.floor((before / divisor) * 100) / 100).toFixed(2);
	return [
		`${REFUSED[scope]} to ${atLeast}${score}, over the limit of 1 (${atLeast}${integer(total)} estimated tokens; ${LIMIT_NAME[limit.source]} allows ${integer(limit.tokens)}).`,
		`Calls already let through: ${integer(admitted.length)}, at a score of ${running}; they are not affected.`,
		...describeEntries(entries),
		`Make fewer calls: put several items into one call, tighten the loop, or run a small batch and read its results first. If this volume is intended, ${RAISE[limit.source]}.`,
	].join("\n");
}

export class CostMeter {
	readonly #scope: CostScope;
	readonly #readLimit: () => Promise<CostLimit>;
	readonly #grade: Grader;
	readonly #admitted: Entry[] = [];
	readonly #pending: Request[] = [];
	#limit: Promise<CostLimit> | undefined;
	#deciding = false;

	constructor(scope: CostScope, readLimit: () => Promise<CostLimit>, grade: Grader) {
		this.#scope = scope;
		this.#readLimit = readLimit;
		this.#grade = grade;
	}

	admit(calls: readonly CostedCall[]): Promise<string | undefined> {
		const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
		this.#pending.push({ entries: calls.map((call) => ({ call, grade: undefined })), since: Date.now(), resolve, reject });
		if (!this.#deciding) void this.#decidePending();
		return promise;
	}

	async #decidePending(): Promise<void> {
		this.#deciding = true;
		for (let request = this.#pending.shift(); request !== undefined; request = this.#pending.shift()) {
			await this.#decide(request).then(request.resolve, request.reject);
		}
		this.#deciding = false;
	}

	async #decide({ entries, since }: Request): Promise<string | undefined> {
		this.#limit ??= this.#readLimit();
		const limit = await this.#limit;
		const exceeds = (ungraded: Complexity): boolean => costOf(this.#admitted, ungraded) + costOf(entries, ungraded) > limit.tokens;
		if (exceeds("A")) {
			if (exceeds("C")) return refusal(this.#scope, this.#admitted, entries, limit);
			await this.#gradeWith(entries, since, limit);
			if (exceeds("A")) return refusal(this.#scope, this.#admitted, entries, limit);
		}
		this.#admitted.push(...entries);
		return undefined;
	}

	async #gradeWith(entries: readonly Entry[], since: number, limit: CostLimit): Promise<void> {
		const isUngraded = ({ grade }: Entry): boolean => grade === undefined;
		const needed = [...this.#admitted, ...entries].filter(isUngraded);
		if (needed.length === 0) return;
		if (Date.now() - since >= GRADER_DEADLINE_MS) {
			for (const entry of needed) entry.grade = "A";
			return;
		}
		const room = limit.tokens - costOf(this.#admitted, "C");
		const ahead = this.#pending
			.flatMap((request) => (costOf(request.entries, "C") <= room ? request.entries.filter(isUngraded) : []))
			.slice(0, MAX_GRADED_AHEAD);
		const graded = [...needed, ...ahead];
		const grades = await this.#grade(graded.map(({ call }) => call));
		for (const [index, entry] of graded.entries()) entry.grade = grades[index] ?? "A";
	}
}

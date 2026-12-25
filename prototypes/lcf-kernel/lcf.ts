declare const brand: unique symbol;
type Handle<Name extends string> = string & { readonly [brand]: Name };

export type Snapshot = Handle<"Snapshot">;
export type IntThm = Handle<"IntThm">;
export type ExtThm = Handle<"ExtThm">;
export type GoalThm = Handle<"GoalThm">;
export type Scope = Handle<"Scope">;

export type Checker = { readonly definition: { readonly language: "bash" | "bun"; readonly source: string } };
export type ExtPasses = { readonly kind: "ExtPasses"; readonly checker: Checker };
export type ExtFails = { readonly kind: "ExtFails"; readonly checker: Checker };
export type ExtRegressed = { readonly kind: "ExtRegressed"; readonly checker: Checker; readonly since: Snapshot };
export type Meets = { readonly kind: "Meets"; readonly claim: string };
export type IntPasses = { readonly kind: "IntPasses"; readonly checker: Checker };
export type ExtAtom = ExtPasses | ExtFails | ExtRegressed;
export type IntAtom = Meets | IntPasses;
export type Atom = ExtAtom | IntAtom;
export type Hole<Text extends string = string> = { readonly kind: "Hole"; readonly text: Text };

export type Advanced = { readonly kind: "Advanced"; readonly snapshot: Snapshot; readonly reply: string };
export type Fault = { readonly kind: "Fault"; readonly evidence: string };
export type CheckFailed = { readonly kind: "CheckFailed"; readonly evidence: string };
export type CheckPassed = { readonly kind: "CheckPassed"; readonly evidence: string };
export type Unjudged = { readonly kind: "Unjudged"; readonly evidence: string };
export type NotDischarged = { readonly kind: "NotDischarged"; readonly internal: IntAtom[]; readonly external: ExtAtom[] };
export type Unproved = { readonly kind: "Unproved"; readonly atom: Atom; readonly evidence: string };
export type Failure = Fault | (CheckFailed & { atom: Atom }) | (Unjudged & { atom: Atom }) | Unproved;

export type Goal = { readonly start: Snapshot; readonly internal: readonly IntAtom[]; readonly external: readonly ExtAtom[] };
export type Discharge = { readonly subject: Snapshot; readonly intThm: IntThm | null; readonly extThms: readonly ExtThm[] };

export interface Kernel {
	capture(): Promise<Snapshot>;
	act(prompt: string, from: Snapshot): Promise<Advanced | Fault>;
	eval(prompt: string, caps: { read?: Snapshot }): Promise<string | Fault>;
	tree(snapshot: Snapshot): Promise<string>;
	checkExt(checker: Checker, snapshot: Snapshot): Promise<ExtThm | CheckFailed | Fault>;
	refuteExt(checker: Checker, snapshot: Snapshot): Promise<ExtThm | CheckPassed | Fault>;
	regressedExt(since: Snapshot, red: ExtThm, green: ExtThm): Promise<ExtThm>;
	extConcl(theorem: ExtThm): Promise<{ after: Snapshot; atom: ExtAtom }>;
	extEvidence(theorem: ExtThm): Promise<string[]>;
	checkInt(checker: Checker, snapshot: Snapshot): Promise<IntThm | CheckFailed | Fault>;
	judge(snapshot: Snapshot, claim: string): Promise<IntThm | Unjudged | Fault>;
	conjInt(a: IntThm, b: IntThm): Promise<IntThm>;
	intConcl(theorem: IntThm): Promise<{ subject: Snapshot; spec: IntAtom[] }>;
	intOracles(theorem: IntThm): Promise<string[]>;
	openGoal(goal: Goal): Promise<Scope>;
	closeGoal(scope: Scope, discharge: Discharge): Promise<GoalThm | NotDischarged>;
	goalConcl(theorem: GoalThm): Promise<{ goal: Goal; discharge: Discharge }>;
	land(snapshot: Snapshot): Promise<{ snapshot: Snapshot; checkoutEqualsSnapshot: true; files: string[] }>;
}

const OPS = [
	"capture",
	"act",
	"eval",
	"tree",
	"checkExt",
	"refuteExt",
	"regressedExt",
	"extConcl",
	"extEvidence",
	"checkInt",
	"judge",
	"conjInt",
	"intConcl",
	"intOracles",
	"openGoal",
	"closeGoal",
	"goalConcl",
	"land",
] as const satisfies readonly (keyof Kernel)[];

export type Tool = { lcf(input: { op: string; args: string }): Promise<{ text: string; details: { value: unknown }; isError?: boolean }> };

export type Level<R extends Atom | Hole> = {
	readonly requires: readonly R[];
	fill<Text extends string, A extends Atom>(text: Text & Extract<R, Hole>["text"], atom: A): Level<Exclude<R, Hole<Text>> | A>;
};

export type Verified = { readonly kind: "verified"; readonly intThm: IntThm | null; readonly extThms: ExtThm[]; readonly failures: Failure[] };
export type Stopped = Fault & { readonly snapshot: Snapshot; readonly reply: string };
export type Reached =
	| { readonly kind: "reached"; readonly theorem: GoalThm; readonly snapshot: Snapshot; readonly reply: string }
	| { readonly kind: "unmet"; readonly snapshot: Snapshot; readonly failures: Failure[]; readonly reply: string }
	| Stopped;
export type Red =
	| {
			readonly kind: "red";
			readonly tested: Snapshot;
			readonly theorem: ExtThm;
			readonly atom: ExtRegressed;
			readonly reply: string;
			prove(snapshot: Snapshot): Promise<ExtThm[] | Fault>;
	  }
	| { readonly kind: "notRed"; readonly tested: Snapshot; readonly why: CheckPassed; readonly reply: string }
	| Stopped;

export type Step = (from: Snapshot, failures: readonly Failure[], attempt: number) => Promise<Advanced | Fault>;
export type ReachOptions = { readonly tries?: number; readonly known?: (snapshot: Snapshot) => Promise<readonly ExtThm[] | Fault> };

export interface Lcf extends Kernel {
	bash(source: string): Checker;
	bun(source: string): Checker;
	passes(checker: Checker): ExtPasses;
	claim(text: string): Meets;
	hole<const Text extends string>(text: Text): Hole<Text>;
	level<const R extends readonly (Atom | Hole)[]>(...requires: R): Level<R[number]>;
	verify(snapshot: Snapshot, wanted: Level<Atom>, known?: readonly ExtThm[]): Promise<Verified | Fault>;
	reach(start: Snapshot, wanted: Level<Atom>, step: Step, options?: ReachOptions): Promise<Reached>;
	redThenGreen(start: Snapshot, checker: Checker, writeTest: string): Promise<Red>;
}

const isExternal = (atom: Atom): atom is ExtAtom => atom.kind !== "Meets" && atom.kind !== "IntPasses";

export function lcfOf(tool: Tool): Lcf {
	// SAFETY: OPS lists the Kernel method names, and the kernel tool returns each operation's declared result.
	const kernel = Object.fromEntries(
		OPS.map((op) => [
			op,
			async (...args: unknown[]) => {
				const reply = await tool.lcf({ op, args: JSON.stringify(args) });
				if (reply.isError) throw new Error(`${op}: ${reply.text}`);
				return reply.details.value;
			},
		]),
	) as unknown as Kernel;

	const failed = new Map<string, CheckFailed>();
	const check = async (checker: Checker, snapshot: Snapshot): Promise<ExtThm | CheckFailed | Fault> => {
		const key = JSON.stringify([await kernel.tree(snapshot), checker]);
		const before = failed.get(key);
		if (before) return before;
		const result = await kernel.checkExt(checker, snapshot);
		if (typeof result !== "string" && result.kind === "CheckFailed") failed.set(key, result);
		return result;
	};

	const level = <const R extends readonly (Atom | Hole)[]>(...requires: R): Level<R[number]> => ({
		requires,
		fill: (text, atom) => level(...requires.map((want) => (want.kind === "Hole" && want.text === text ? atom : want))) as never,
	});

	const verify = async (snapshot: Snapshot, wanted: Level<Atom>, known: readonly ExtThm[] = []): Promise<Verified | Fault> => {
		const extThms: ExtThm[] = [];
		const failures: Failure[] = [];
		let intThm: IntThm | null = null;
		const conclusions: { theorem: ExtThm; after: Snapshot; atom: ExtAtom }[] = [];
		for (const theorem of known) conclusions.push({ theorem, ...(await kernel.extConcl(theorem)) });
		for (const atom of wanted.requires) {
			const have = conclusions.find((at) => at.after === snapshot && JSON.stringify(at.atom) === JSON.stringify(atom));
			if (have) {
				extThms.push(have.theorem);
				continue;
			}
			switch (atom.kind) {
				case "Meets":
				case "IntPasses": {
					const made = atom.kind === "Meets" ? await kernel.judge(snapshot, atom.claim) : await kernel.checkInt(atom.checker, snapshot);
					if (typeof made === "string") intThm = intThm === null ? made : await kernel.conjInt(intThm, made);
					else if (made.kind === "Fault") return made;
					else failures.push({ ...made, atom });
					break;
				}
				case "ExtPasses": {
					const made = await check(atom.checker, snapshot);
					if (typeof made === "string") extThms.push(made);
					else if (made.kind === "Fault") return made;
					else failures.push({ ...made, atom });
					break;
				}
				case "ExtFails":
				case "ExtRegressed":
					failures.push({ kind: "Unproved", atom, evidence: "needs a theorem made elsewhere; supply it through `known`" });
					break;
				default: {
					const unreachable: never = atom;
					return unreachable;
				}
			}
		}
		return { kind: "verified", intThm, extThms, failures };
	};

	const reach = async (start: Snapshot, wanted: Level<Atom>, step: Step, options: ReachOptions = {}): Promise<Reached> => {
		const scope = await kernel.openGoal({
			start,
			internal: wanted.requires.filter((atom): atom is IntAtom => !isExternal(atom)),
			external: wanted.requires.filter(isExternal),
		});
		let snapshot = start;
		let reply = "";
		let failures: Failure[] = [];
		for (let attempt = 1; attempt <= (options.tries ?? 3); attempt++) {
			const next = await step(snapshot, failures, attempt);
			if (next.kind === "Fault") {
				failures = [next];
				continue;
			}
			({ snapshot, reply } = next);
			const known = (await options.known?.(snapshot)) ?? [];
			if ("kind" in known) return { ...known, snapshot, reply };
			const result = await verify(snapshot, wanted, known);
			if (result.kind === "Fault") return { ...result, snapshot, reply };
			const closed = await kernel.closeGoal(scope, { subject: snapshot, intThm: result.intThm, extThms: result.extThms });
			if (typeof closed === "string") return { kind: "reached", theorem: closed, snapshot, reply };
			failures = result.failures;
		}
		return { kind: "unmet", snapshot, failures, reply };
	};

	const redThenGreen = async (start: Snapshot, checker: Checker, writeTest: string): Promise<Red> => {
		const written = await kernel.act(writeTest, start);
		if (written.kind === "Fault") return { ...written, snapshot: start, reply: "" };
		const { snapshot: tested, reply } = written;
		const theorem = await kernel.refuteExt(checker, tested);
		if (typeof theorem !== "string") return theorem.kind === "Fault" ? { ...theorem, snapshot: tested, reply } : { kind: "notRed", tested, why: theorem, reply };
		return {
			kind: "red",
			tested,
			theorem,
			atom: { kind: "ExtRegressed", checker, since: start },
			reply,
			prove: async (snapshot) => {
				const green = await check(checker, snapshot);
				if (typeof green === "string") return [green, await kernel.regressedExt(start, theorem, green)];
				return green.kind === "Fault" ? green : [];
			},
		};
	};

	return {
		...kernel,
		bash: (source) => ({ definition: { language: "bash", source } }),
		bun: (source) => ({ definition: { language: "bun", source } }),
		passes: (checker) => ({ kind: "ExtPasses", checker }),
		claim: (text) => ({ kind: "Meets", claim: text }),
		hole: (text) => ({ kind: "Hole", text }),
		level,
		verify,
		reach,
		redThenGreen,
	};
}

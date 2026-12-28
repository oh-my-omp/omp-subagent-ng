import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
	type Complexity,
	type CostedCall,
	type CostLimit,
	CostMeter,
	callCost,
	type Effort,
	type Grader,
} from "../extensions/_shared/call-cost.ts";
import { createGrader } from "../extensions/_shared/call-grader.ts";
import type { DispatchAsk } from "../extensions/_shared/dispatch-gates.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";

const EFFORTS = { low: "low", high: "high" } as const satisfies Record<string, `${Effort}`>;

const call = (sample: string, effort: keyof typeof EFFORTS = "high", inputChars = 0): CostedCall => ({
	label: "completion()",
	effort: EFFORTS[effort] as Effort,
	inputChars,
	sample,
});

const setting = (tokens: number) => async (): Promise<CostLimit> => ({ tokens, source: "setting" });

function gradedBy(gradeOf: (sample: string) => Complexity | undefined) {
	const batches: string[][] = [];
	const grade: Grader = async (calls) => {
		batches.push(calls.map(({ sample }) => sample));
		await Bun.sleep(1);
		return calls.map(({ sample }) => gradeOf(sample));
	};
	return { batches, grade };
}

afterEach(() => {
	setSystemTime();
});

describe("call cost", () => {
	test("a call costs its input tokens plus the complexity multiple of its effort's fixed amount", () => {
		expect((["A", "B", "C"] as const).map((complexity) => callCost(call("x", "high", 401), complexity))).toEqual([60_101, 30_101, 6_101]);
		expect(callCost(call("x", "low", 0), "A")).toBe(30_000);
	});

	test("calls that fit as A are let through without asking the judge, up to exactly the limit", async () => {
		const { batches, grade } = gradedBy(() => "C");
		const meter = new CostMeter("eval", setting(120_000), grade);
		expect(await meter.admit([call("1")])).toBeUndefined();
		expect(await meter.admit([call("2")])).toBeUndefined();
		expect(batches).toEqual([]);
	});

	test("grades make room for more calls, and what was let through never adds up to more than the limit", async () => {
		const { batches, grade } = gradedBy(() => "B");
		const meter = new CostMeter("eval", setting(100_000), grade);
		const outcomes: boolean[] = [];
		for (let index = 0; index < 6; index += 1) outcomes.push((await meter.admit([call(`${index}`)])) === undefined);
		expect(outcomes).toEqual([true, true, true, false, false, false]);
		expect(batches[0]).toEqual(["0", "1"]);
	});

	test("400 calls made at once are decided with a few judge requests and stay under the limit", async () => {
		const { batches, grade } = gradedBy(() => "C");
		const meter = new CostMeter("eval", setting(1_000_000), grade);
		const outcomes = await Promise.all(Array.from({ length: 400 }, (_, index) => meter.admit([call(`${index}`)])));
		expect(outcomes.filter((refusal) => refusal === undefined).length).toBe(166);
		expect(batches.length).toBeLessThanOrEqual(3);
	});

	test("400 calls made at once that are graded A take no more judge requests, and cheaper ones among them still fit", async () => {
		const { batches, grade } = gradedBy((sample) => (Number(sample) < 350 ? "A" : "C"));
		const meter = new CostMeter("eval", setting(1_000_000), grade);
		const outcomes = await Promise.all(Array.from({ length: 400 }, (_, index) => meter.admit([call(`${index}`)])));
		const through = outcomes.flatMap((refusal, index) => (refusal === undefined ? [index] : []));
		expect(through).toEqual([...Array.from({ length: 16 }, (_, index) => index), 350, 351, 352, 353, 354, 355]);
		expect(batches.length).toBeLessThanOrEqual(2);
	});

	test("a call that already waited as long as the judge may take is decided as A without another judge request", async () => {
		const start = Date.now();
		let requests = 0;
		const meter = new CostMeter("eval", setting(60_000), async (calls) => {
			requests += 1;
			setSystemTime(start + 13_000);
			return calls.slice(0, 1).map(() => "C");
		});
		setSystemTime(start);
		const first = meter.admit([call("first", "high", 4)]);
		const batch = Array.from({ length: 401 }, (_, index) => meter.admit([call(`${index}`)]));
		expect(await first).toBeUndefined();
		expect((await Promise.all(batch)).every((refusal) => refusal?.includes("complexity A"))).toBe(true);
		expect(requests).toBe(1);
	});

	test("a refused call is not counted: a cheaper one after it still fits, and the refusal names what counts", async () => {
		const { grade } = gradedBy((sample) => (sample === "small" ? "C" : "A"));
		const meter = new CostMeter("eval", setting(70_000), grade);
		expect(await meter.admit([call("big")])).toBeUndefined();
		const refusal = await meter.admit([call("bigger", "high", 400)]);
		expect(refusal).toContain("to 1.72, over the limit of 1 (120,100 estimated tokens; `preflight.budget` allows 70,000)");
		expect(refusal).toContain("Calls already let through: 1, at a score of 0.85");
		expect(refusal).toContain("1 × completion(): effort high, complexity A, ~60,100 tokens");
		expect(refusal).not.toMatch(/\$|cheaper/);
		expect(await meter.admit([call("small")])).toBeUndefined();
	});

	test("a batch that cannot fit even as C is refused whole without asking the judge", async () => {
		const { batches, grade } = gradedBy(() => "C");
		const meter = new CostMeter("flow", setting(1_000_000), grade);
		const refusal = await meter.admit(Array.from({ length: 400 }, () => call("x")));
		expect(refusal).toContain("This round of `agent()` calls was not started");
		expect(refusal).toContain("at least 2.40");
		expect(batches).toEqual([]);
		expect(await meter.admit([call("x")])).toBeUndefined();
	});

	test("a call the judge gives no grade counts as A", async () => {
		const { grade } = gradedBy(() => undefined);
		const meter = new CostMeter("eval", setting(100_000), grade);
		expect(await meter.admit([call("1")])).toBeUndefined();
		expect(await meter.admit([call("2")])).toContain("complexity A");
	});

	test("a limit that cannot be read rejects the call instead of letting it through", async () => {
		const meter = new CostMeter("eval", async () => Promise.reject(new Error("bad setting")), gradedBy(() => "C").grade);
		await expect(meter.admit([call("1")])).rejects.toThrow("bad setting");
	});
});

describe("complexity judge", () => {
	const ctx = stubExtensionContext({});
	const log = { info: () => {}, warn: () => {} };

	test("equal calls share one line, and unreadable or missing answers are left ungraded", async () => {
		const prompts: string[] = [];
		const ask: DispatchAsk = () => async (_system, prompt) => {
			prompts.push(prompt);
			return { kind: "text", text: "1: C\n2: maybe\n3) B" };
		};
		const grades = await createGrader(log, ask)(ctx)([call("a"), call("b"), call("a"), call("c"), call("d")]);
		expect(prompts).toEqual(['1. completion(): "a"\n2. completion(): "b"\n3. completion(): "c"\n4. completion(): "d"']);
		expect(grades).toEqual(["C", undefined, "C", "B", undefined]);
	});

	test("many calls are split over several requests and keep their own grades", async () => {
		const sizes: number[] = [];
		const ask: DispatchAsk = () => async (_system, prompt) => {
			const lines = prompt.split("\n");
			sizes.push(lines.length);
			return { kind: "text", text: lines.map((line, index) => `${index + 1}: ${line.includes("odd") ? "B" : "C"}`).join("\n") };
		};
		const calls = Array.from({ length: 120 }, (_, index) => call(`${index} ${index % 2 ? "odd" : "even"}`));
		const grades = await createGrader(log, ask)(ctx)(calls);
		expect(sizes).toEqual([50, 50, 20]);
		expect(grades).toEqual(calls.map((_, index) => (index % 2 ? "B" : "C")));
	});

	test("without an answer nothing is graded", async () => {
		const ask: DispatchAsk = () => async () => ({ kind: "unknown", why: "no model" });
		expect(await createGrader(log, ask)(ctx)([call("a")])).toEqual([undefined]);
	});
});

import type { Lcf } from "../lcf.ts";

export default async function (lcf: Lcf) {
	const { capture, act, redThenGreen, level, passes, hole, bash, bun, reach, land } = lcf;
	const start = await capture();
	const suite = bash("bun test");
	const red = await redThenGreen(start, suite, "write the test");
	if (red.kind !== "red") return red;
	const wanted = level(passes(suite), red.atom, hole("fast")).fill("fast", passes(bun("fail('no')")));
	const done = await reach(start, wanted, (from) => act("fix it", from === start ? red.tested : from), { known: red.prove });
	if (done.kind !== "reached") return done;
	return land(done.snapshot);
}

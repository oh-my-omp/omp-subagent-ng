import type { Lcf } from "../lcf.ts";

export default async function (lcf: Lcf) {
	const { capture, redThenGreen, level, passes, hole, bash, reach, land, checkExt, regressedExt, closeGoal, openGoal } = lcf;
	const start = await capture();
	const suite = bash("bun test");
	await redThenGreen(start, passes(suite), "lcf-3: an atom where a checker belongs");
	act("lcf-3: a name that was never defined", start);
	const open = level(passes(suite), hole("fast"));
	await reach(start, open, async () => start);
	open.fill("misspelt", passes(suite));
	const made = await lcf.act("unchecked fault", start);
	await land(made.snapshot);
	const green = await checkExt(suite, start);
	await regressedExt(start, green, green);
	const scope = await openGoal({ start, internal: [], external: [passes(suite)] });
	await closeGoal(scope, { subject: start, intThm: null, extThms: [start] });
	await checkExt(suite, "s1");
}

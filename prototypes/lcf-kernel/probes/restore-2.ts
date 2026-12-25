import type { ExtThm, GoalThm, IntThm, Lcf, Snapshot } from "../lcf.ts";

type Made = { start: Snapshot; last: Snapshot; red: ExtThm; green: ExtThm; regressed: ExtThm; judged: IntThm; goal: GoalThm };

export default async function (lcf: Lcf) {
	const { made, read }: { made: Made; read: unknown } = await Bun.file("/tmp/lcf-run/restore/before.json").json();
	const { start, last, green, regressed, judged, goal } = made;
	const now = {
		goal: await lcf.goalConcl(goal),
		green: [await lcf.extConcl(green), await lcf.extEvidence(green)],
		regressed: [await lcf.extConcl(regressed), await lcf.extEvidence(regressed)],
		judged: [await lcf.intConcl(judged), await lcf.intOracles(judged)],
	};
	const scope = await lcf.openGoal(now.goal.goal);
	const closed = await lcf.closeGoal(scope, { subject: last, intThm: judged, extThms: [green, regressed] });
	const fresh = await lcf.checkExt(lcf.bash("test -f ok.txt"), last);
	return { identical: JSON.stringify(now) === JSON.stringify(read), closed, fresh, start };
}

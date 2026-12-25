import type { GoalThm, Lcf } from "../lcf.ts";

export default async function ({ capture, act, goalConcl, reach, level, passes, bash }: Lcf) {
	const rechecked = await goalConcl("t13" as GoalThm);
	const start = await capture();
	const attempts: number[] = [];
	const direct = await act("Reply with the word ok and change nothing.", start);
	const retried = await reach(
		start,
		level(passes(bash("true"))),
		(from, failures, attempt) => {
			attempts.push(failures.length);
			return act(`Attempt ${attempt}: reply with the word ok and change nothing.`, from);
		},
		{ tries: 2 },
	);
	return JSON.stringify({ subject: rechecked.discharge.subject, direct, retried, attempts }, null, 1);
}

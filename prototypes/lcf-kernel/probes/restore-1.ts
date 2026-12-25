import * as fs from "node:fs/promises";
import type { ExtThm, GoalThm, IntThm, Lcf } from "../lcf.ts";

const REPO = "/tmp/lcf-run/restore/repo";

function theorem<T extends ExtThm | IntThm | GoalThm>(made: T | { kind: string }): T {
	if (typeof made !== "string") throw new Error(JSON.stringify(made));
	return made;
}

export default async function (lcf: Lcf) {
	const { capture, act, tree, checkExt, refuteExt, regressedExt, judge, openGoal, closeGoal, passes, claim, bash } = lcf;
	const start = await capture();
	const treeBefore = await tree(start);
	await Bun.write(`${REPO}/scratch.txt`, "changed inside the same entry\n");
	const again = await capture();
	const treeAgain = await tree(again);
	await fs.rm(`${REPO}/scratch.txt`);

	const checker = bash("date +%s%N; test -f ok.txt");
	const first = await act("Create a file note.txt in the working directory containing the word red. Do nothing else.", start);
	if (first.kind === "Fault") return first;
	const red = theorem<ExtThm>(await refuteExt(checker, first.snapshot));
	const second = await act("Create a file ok.txt in the working directory containing the word ok. Do nothing else.", first.snapshot);
	if (second.kind === "Fault") return second;
	const green = theorem<ExtThm>(await checkExt(checker, second.snapshot));
	const regressed = await regressedExt(start, red, green);
	const said = claim("a file named ok.txt exists in the repository root");
	const judged = theorem<IntThm>(await judge(second.snapshot, said.claim));
	const scope = await openGoal({ start, internal: [said], external: [passes(checker), { kind: "ExtRegressed", checker, since: start }] });
	const goal = theorem<GoalThm>(await closeGoal(scope, { subject: second.snapshot, intThm: judged, extThms: [green, regressed] }));

	const made = { start, last: second.snapshot, red, green, regressed, judged, goal };
	const read = {
		goal: await lcf.goalConcl(goal),
		green: [await lcf.extConcl(green), await lcf.extEvidence(green)],
		regressed: [await lcf.extConcl(regressed), await lcf.extEvidence(regressed)],
		judged: [await lcf.intConcl(judged), await lcf.intOracles(judged)],
	};
	await Bun.write("/tmp/lcf-run/restore/before.json", JSON.stringify({ made, read }));
	return { sameSnapshot: again === start, sameTree: treeAgain === treeBefore, made };
}

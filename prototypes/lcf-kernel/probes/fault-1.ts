import type { Lcf } from "../lcf.ts";

export default async function (lcf: Lcf) {
	const { capture, act, checkExt, refuteExt, checkInt, judge, conjInt, openGoal, closeGoal, goalConcl, reach, level, passes, claim, bash, bun } = lcf;
	const start = await capture();
	const made = await act("Create the file note.txt holding the single line: made by the subagent. Use the write tool. Then reply with exactly the word finished.", start);
	if (made.kind === "Fault") return made;
	const at = made.snapshot;

	const faults = {
		extBashSyntax: await refuteExt(bash("if"), at),
		extMissingCommand: await refuteExt(bash("nosuchcommand_x"), at),
		extBunSyntax: await refuteExt(bun("const ="), at),
		extBunThrow: await refuteExt(bun("throw new Error('boom')"), at),
		intBashSyntax: await checkInt(bash("if"), at),
		intBunSyntax: await checkInt(bun("const ="), at),
		intNamesCheckout: await checkInt(bash("cat /tmp/lcf-run/fault/repo/README.md"), at),
	};

	const wrote = bun(`if (!calls.some((call) => call.name === "write")) fail("no write call");`);
	const exists = bash("test -f note.txt");
	const said = "the file note.txt holds the line: made by the subagent";
	const ordinary = {
		extFails: await refuteExt(bash("exit 1"), at),
		extCheckFailed: await checkExt(bun("fail('no')"), at),
		extCheckPassed: await refuteExt(exists, at),
		extPasses: await checkExt(exists, at),
		intPasses: await checkInt(wrote, at),
		intPassesBash: await checkInt(bash("grep -q note.txt"), at),
		intCheckFailed: await checkInt(bun("fail('never')"), at),
		meets: await judge(at, said),
		unjudged: await judge(at, "the file note.txt holds the word banana"),
	};

	const { extPasses, intPasses, meets } = ordinary;
	const goal = await (async () => {
		if (typeof extPasses !== "string" || typeof intPasses !== "string" || typeof meets !== "string") return "a theorem is missing";
		const intThm = await conjInt(intPasses, meets);
		const wanted = { start, internal: [{ kind: "IntPasses", checker: wrote } as const, claim(said)], external: [passes(exists)] };
		const early = await closeGoal(await openGoal(wanted), { subject: at, intThm: intPasses, extThms: [extPasses] });
		const theorem = await closeGoal(await openGoal(wanted), { subject: at, intThm, extThms: [extPasses] });
		return { early, theorem, concl: typeof theorem === "string" ? await goalConcl(theorem) : null };
	})();

	const stopped = await reach(start, level(passes(bash("if"))), (from) => act("Reply with the word ok and change nothing.", from));
	return JSON.stringify({ start, made, faults, ordinary, goal, stopped }, null, 1);
}

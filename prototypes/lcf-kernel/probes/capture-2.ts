import type { Lcf, Snapshot } from "../lcf.ts";

const outcome = async (run: () => Promise<unknown>) => run().catch((error: Error) => ({ refused: error.message }));

export default async function ({ capture, act, checkExt, refuteExt, bash }: Lcf) {
	const readme = bash("test -f README.md");
	const first = "s1" as Snapshot;
	const second = await capture();
	const old = { check: await outcome(() => checkExt(readme, first)), refute: await outcome(() => refuteExt(readme, first)) };
	const current = await checkExt(readme, second);
	const made = await act("Reply with the word ok and change nothing.", second);
	if (made.kind === "Advanced") await Bun.write("/tmp/lcf-run/capture/made.json", JSON.stringify(made.snapshot));
	return JSON.stringify({ second, old, current, made }, null, 1);
}

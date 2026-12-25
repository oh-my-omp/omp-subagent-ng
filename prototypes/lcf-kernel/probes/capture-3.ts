import type { Lcf, Snapshot } from "../lcf.ts";

export default async function ({ capture, checkExt, bash }: Lcf) {
	const third = await capture();
	const made = JSON.parse(await Bun.file("/tmp/lcf-run/capture/made.json").text()) as Snapshot;
	return JSON.stringify({ third, made, checked: await checkExt(bash("test -f README.md"), made) });
}

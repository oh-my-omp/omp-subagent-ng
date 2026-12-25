import type { Lcf, Snapshot } from "../lcf.ts";

export default async function ({ capture, checkInt, bun }: Lcf) {
	const later = bun(`if (JSON.stringify(calls).includes("probe-fault-2")) fail("sees the second cell");`);
	const now = await capture();
	return JSON.stringify({ first: await checkInt(later, "s1" as Snapshot), now: await checkInt(later, now) }, null, 1);
}

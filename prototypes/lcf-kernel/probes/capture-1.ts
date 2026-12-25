import type { Lcf } from "../lcf.ts";

export default async function ({ capture, checkExt, bash }: Lcf) {
	const first = await capture();
	return JSON.stringify({ first, again: await capture(), checked: await checkExt(bash("test -f README.md"), first) });
}

import { writeFileSync } from "node:fs";

declare global {
	function fail(reason: unknown): never;
}

const verdict = process.env.LCF_VERDICT;
delete process.env.LCF_VERDICT;

globalThis.fail = (reason) => {
	if (verdict) writeFileSync(verdict, String(reason));
	console.error(String(reason));
	process.exit(1);
};

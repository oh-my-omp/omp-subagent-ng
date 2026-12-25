import * as fs from "node:fs/promises";
import { type Lcf, lcfOf, type Tool } from "./lcf.ts";

const HOME = import.meta.dir;

export async function problemsOf(file: string): Promise<string> {
	const child = Bun.spawn(
		[
			`${HOME}/../../node_modules/.bin/tsc`,
			"--ignoreConfig",
			"--noEmit",
			"--strict",
			"--skipLibCheck",
			"--module",
			"esnext",
			"--moduleResolution",
			"bundler",
			"--target",
			"esnext",
			"--allowImportingTsExtensions",
			"--types",
			"bun",
			file,
		],
		{ cwd: HOME, stdout: "pipe", stderr: "pipe" },
	);
	const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
	return code === 0 ? "" : output.trim();
}

export default async function run(tool: Tool, file: string): Promise<unknown> {
	const copy = `${HOME}/.runs/${Bun.hash(await Bun.file(file).text()).toString(16)}-${Date.now()}.ts`;
	await fs.mkdir(`${HOME}/.runs`, { recursive: true });
	await fs.copyFile(file, copy);
	const problems = await problemsOf(copy);
	if (problems !== "") throw new Error(`The type check failed, so nothing was run:\n${problems.replaceAll(copy, file).replaceAll(copy.slice(HOME.length + 1), file)}`);
	const { default: orchestrate }: { default: (lcf: Lcf) => Promise<unknown> } = await import(copy);
	return orchestrate(lcfOf(tool));
}

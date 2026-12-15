import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { getRepoRoot } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { hasErrorCode } from "./errors.ts";
import { readOptional, sessionArtifactsDir } from "./session-files.ts";

export type Checkout = { readonly kind: "git"; readonly tree: string } | { readonly kind: "untracked" };

export type PassingCheck = { readonly box: string; readonly command: string; readonly checkout: Checkout };

const checkoutSchema = z.union([
	z.object({ kind: z.literal("git"), tree: z.string().min(1) }),
	z.object({ kind: z.literal("untracked") }),
]);

const passingCheckSchema = z.object({ box: z.string(), command: z.string(), checkout: checkoutSchema });

async function git(root: string, args: readonly string[], env?: Readonly<Record<string, string>>): Promise<string> {
	const child = Bun.spawn(["git", "-C", root, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		env: env === undefined ? process.env : { ...process.env, ...env },
	});
	const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	if (code !== 0) throw new Error(`git ${args.join(" ")} exited with ${code}: ${stderr.trim()}`);
	return stdout.trim();
}

async function repoRootOf(cwd: string): Promise<string | undefined> {
	try {
		return await getRepoRoot(cwd);
	} catch {
		return undefined;
	}
}

export async function checkoutOf(cwd: string): Promise<Checkout> {
	const root = await repoRootOf(cwd);
	if (root === undefined) return { kind: "untracked" };
	const index = path.resolve(root, await git(root, ["rev-parse", "--git-path", "index"]));
	const scratch = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "omp-swarm-checkout-")), "index");
	try {
		try {
			await fs.copyFile(index, scratch);
		} catch (error) {
			if (!hasErrorCode(error, "ENOENT")) throw error;
		}
		const env = { GIT_INDEX_FILE: scratch };
		await git(root, ["add", "--all", "--", "."], env);
		return { kind: "git", tree: await git(root, ["write-tree"], env) };
	} finally {
		await fs.rm(path.dirname(scratch), { recursive: true, force: true });
	}
}

export function checksFile(sessionFile: string): string {
	return path.join(sessionArtifactsDir(sessionFile), "passing-checks.jsonl");
}

export async function recordPassingCheck(sessionFile: string, check: PassingCheck): Promise<void> {
	const file = checksFile(sessionFile);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.appendFile(file, `${JSON.stringify(check)}\n`);
}

export async function passingChecks(sessionFile: string): Promise<readonly PassingCheck[]> {
	const text = await readOptional(checksFile(sessionFile));
	if (text === undefined) return [];
	return text.split("\n").flatMap((line) => {
		if (line.trim() === "") return [];
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			return [];
		}
		const parsed = passingCheckSchema.safeParse(value);
		return parsed.success ? [parsed.data] : [];
	});
}

export function covers(check: PassingCheck, current: Checkout): boolean {
	switch (current.kind) {
		case "git":
			return check.checkout.kind === "git" && check.checkout.tree === current.tree;
		case "untracked":
			return check.checkout.kind === "untracked";
		default: {
			const unreachable: never = current;
			return unreachable;
		}
	}
}

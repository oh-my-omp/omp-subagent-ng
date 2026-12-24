import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getRepoRoot } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { Shell } from "@oh-my-pi/pi-natives";
import { errorText } from "./errors.ts";
import { readOptional, sessionArtifactsDir } from "./session-files.ts";

export type WorkingDirectory = { readonly path: string; readonly repoRoot: string | undefined };

export type WorkspaceRequest = "shared" | "isolated_from_caller";

export type ForkWorkspace = { readonly kind: "shared" } | { readonly kind: "isolated" };

export function resolveForkWorkspace(requested: WorkspaceRequest | undefined, isolatable: boolean, planMode: boolean): ForkWorkspace {
	const chosen = requested ?? (isolatable ? "isolated_from_caller" : "shared");
	switch (chosen) {
		case "shared":
			return { kind: "shared" };
		case "isolated_from_caller":
			return planMode ? { kind: "shared" } : { kind: "isolated" };
		default: {
			const unreachable: never = chosen;
			return unreachable;
		}
	}
}

export function overlayFilePath(childFile: string): string {
	return path.join(sessionArtifactsDir(childFile), "fork-task.overlay.patch");
}

export async function workingDirectory(cwd: string): Promise<WorkingDirectory> {
	try {
		return { path: cwd, repoRoot: await getRepoRoot(cwd) };
	} catch {
		return { path: cwd, repoRoot: undefined };
	}
}

type GitApply = { readonly kind: "ok" } | { readonly kind: "failed"; readonly message: string };

export async function gitApply(root: string, patch: string, check: boolean): Promise<GitApply> {
	const child = Bun.spawn(["git", "-C", root, "apply", ...(check ? ["--check"] : []), "-"], {
		stdin: Buffer.from(patch),
		stdout: "ignore",
		stderr: "pipe",
	});
	const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	return code === 0 ? { kind: "ok" } : { kind: "failed", message: stderr.trim() || `git apply exited with ${code}` };
}

export type OverlayResult =
	| { readonly kind: "none" }
	| { readonly kind: "applied" }
	| { readonly kind: "failed"; readonly message: string };

export async function applyOverlay(childFile: string, cwd: string): Promise<OverlayResult> {
	const file = overlayFilePath(childFile);
	const patch = await readOptional(file);
	if (patch === undefined) return { kind: "none" };
	await fs.rm(file, { force: true });
	let root: string;
	try {
		root = await getRepoRoot(cwd);
	} catch (error) {
		return { kind: "failed", message: errorText(error) };
	}
	const applied = await gitApply(root, patch, false);
	return applied.kind === "ok" ? { kind: "applied" } : { kind: "failed", message: applied.message };
}

export async function writeOverlay(childFile: string, patch: string): Promise<void> {
	const file = overlayFilePath(childFile);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, patch);
}

function prepareFilePath(childFile: string): string {
	return path.join(sessionArtifactsDir(childFile), "fork-task.prepare");
}

export async function writePrepare(childFile: string, command: string): Promise<void> {
	const file = prepareFilePath(childFile);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, command);
}

export type PrepareResult = { readonly kind: "none" } | { readonly kind: "ran" } | { readonly kind: "failed"; readonly message: string };

const PREPARE_TIMEOUT_MS = 240_000;
const PREPARE_OUTPUT_KEPT = 6000;

export async function runPrepare(childFile: string, cwd: string): Promise<PrepareResult> {
	const file = prepareFilePath(childFile);
	const command = await readOptional(file);
	if (command === undefined) return { kind: "none" };
	await fs.rm(file, { force: true });
	let output = "";
	const result = await new Shell().run({ command, cwd, timeoutMs: PREPARE_TIMEOUT_MS }, (error, chunk) => {
		if (error === null) output += chunk;
	});
	if (result.exitCode === 0 && !result.timedOut && !result.cancelled) return { kind: "ran" };
	const how = result.timedOut ? "timed out" : `exited with ${result.exitCode ?? "no status"}`;
	return { kind: "failed", message: `the \`prepare\` command ${how} in this workspace: ${output.trim().slice(-PREPARE_OUTPUT_KEPT)}` };
}

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { gitInfo } from "@oh-my-pi/pi-natives/vcs";
import { isPidAlive } from "@oh-my-pi/pi-utils";

export type Scope = "file" | "tree";

export type Lifetime = "run" | "job";

const recordSchema = z.object({
	path: z.string(),
	scope: z.enum(["file", "tree"]),
	holder: z.string(),
	pid: z.number(),
	lifetime: z.enum(["run", "job"]),
});

type LeaseRecord = z.infer<typeof recordSchema>;

type Stored = { readonly file: string; readonly record: LeaseRecord };

export type Leases = { readonly dir: string; readonly registry: AgentRegistryApi };

export type Target = { readonly path: string; readonly scope: Scope };

export type LeaseConflict = { readonly path: string; readonly holder: string; readonly leased: string };

export function leasesFor(cwd: string, registry: AgentRegistryApi = AgentRegistry.global()): Leases | undefined {
	const info = gitInfo(cwd);
	return info === null ? undefined : { dir: path.join(path.resolve(cwd, info.gitDir), "omp-subagent-ng", "leases"), registry };
}

export const owns = (holder: string, caller: string): boolean => caller === holder || caller.startsWith(`${holder}.`);

const covers = (tree: string, target: string): boolean =>
	target === tree || target.startsWith(tree.endsWith(path.sep) ? tree : `${tree}${path.sep}`);

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

const recordFile = (leases: Leases, holder: string, target: Target): string =>
	path.join(leases.dir, target.scope === "file" ? `f-${digest(target.path)}.json` : `t-${digest(`${holder}\0${target.path}`)}.json`);

function live(leases: Leases, record: LeaseRecord): boolean {
	if (!isPidAlive(record.pid)) return false;
	if (record.lifetime === "job") return true;
	const status = leases.registry.get(record.holder)?.status;
	return status === undefined || status === "running";
}

async function stored(leases: Leases): Promise<readonly Stored[]> {
	const names = await readdir(leases.dir).catch(() => []);
	const records = await Promise.all(
		names
			.filter((name) => name.endsWith(".json"))
			.map(async (name): Promise<Stored | undefined> => {
				const file = path.join(leases.dir, name);
				const text = await readFile(file, "utf8").catch(() => undefined);
				if (text === undefined) return undefined;
				try {
					const parsed = recordSchema.safeParse(JSON.parse(text));
					return parsed.success ? { file, record: parsed.data } : undefined;
				} catch {
					return undefined;
				}
			}),
	);
	return records.filter((entry): entry is Stored => entry !== undefined);
}

function overlaps(record: LeaseRecord, target: Target): boolean {
	if (record.scope === "tree") return covers(record.path, target.path) || (target.scope === "tree" && covers(target.path, record.path));
	return target.scope === "tree" ? covers(target.path, record.path) : record.path === target.path;
}

function conflictIn(leases: Leases, records: readonly Stored[], caller: string, targets: readonly Target[]): LeaseConflict | undefined {
	for (const target of targets) {
		for (const { record } of records) {
			if (owns(record.holder, caller) || !overlaps(record, target) || !live(leases, record)) continue;
			return { path: target.path, holder: record.holder, leased: record.path };
		}
	}
	return undefined;
}

export async function findConflict(leases: Leases, caller: string, targets: readonly Target[]): Promise<LeaseConflict | undefined> {
	return conflictIn(leases, await stored(leases), caller, targets);
}

export async function claim(
	leases: Leases,
	holder: string,
	targets: readonly Target[],
	lifetime: Lifetime,
): Promise<LeaseConflict | undefined> {
	await mkdir(leases.dir, { recursive: true });
	const records = await stored(leases);
	const conflict = conflictIn(leases, records, holder, targets);
	if (conflict !== undefined) return conflict;
	for (const target of targets) {
		const file = recordFile(leases, holder, target);
		const existing = records.find((entry) => entry.file === file);
		if (existing !== undefined && owns(existing.record.holder, holder)) continue;
		if (existing !== undefined) await unlink(file).catch(() => undefined);
		const record: LeaseRecord = { path: target.path, scope: target.scope, holder, pid: process.pid, lifetime };
		const written = await writeFile(file, JSON.stringify(record), { flag: "wx" }).then(
			() => true,
			() => false,
		);
		if (written) continue;
		const raced = conflictIn(leases, await stored(leases), holder, [target]);
		if (raced !== undefined) return raced;
	}
	return undefined;
}

export async function release(leases: Leases, holder: string): Promise<void> {
	const records = await stored(leases);
	await Promise.all(records.filter(({ record }) => record.holder === holder).map(({ file }) => unlink(file).catch(() => undefined)));
}

const EDIT_HEADER = /^\*\*\* (?:(?:Edit|Add|Delete|Update) File|Move to):\s*(.+?)\s*$/gm;

const URL_PATH = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

const GLOB_CHARS = /[*?[{]/;

const editInputSchema = z.object({ input: z.string() });
const writeInputSchema = z.object({ path: z.string() });
const deleteInputSchema = z.object({ paths: z.array(z.string()) });
const astEditInputSchema = z.object({ paths: z.array(z.string()) });

function fileTarget(cwd: string, raw: string): Target | undefined {
	const trimmed = raw.trim();
	if (trimmed === "" || URL_PATH.test(trimmed)) return undefined;
	return { path: path.resolve(cwd, trimmed), scope: "file" };
}

function globTarget(cwd: string, raw: string): Target | undefined {
	const trimmed = raw.trim();
	if (trimmed === "" || URL_PATH.test(trimmed)) return undefined;
	const at = trimmed.search(GLOB_CHARS);
	if (at === -1) return { path: path.resolve(cwd, trimmed), scope: "tree" };
	const prefix = trimmed.slice(0, at);
	const directory = prefix.endsWith("/") ? prefix : path.dirname(prefix);
	return { path: path.resolve(cwd, directory), scope: "tree" };
}

export function editTargets(toolName: string, input: unknown, cwd: string): readonly Target[] | undefined {
	const defined = (targets: readonly (Target | undefined)[]): readonly Target[] =>
		targets.filter((target): target is Target => target !== undefined);
	switch (toolName) {
		case "edit": {
			const parsed = editInputSchema.safeParse(input);
			return parsed.success ? defined([...parsed.data.input.matchAll(EDIT_HEADER)].map((match) => fileTarget(cwd, match[1] ?? ""))) : [];
		}
		case "write": {
			const parsed = writeInputSchema.safeParse(input);
			return parsed.success ? defined([fileTarget(cwd, parsed.data.path)]) : [];
		}
		case "delete": {
			const parsed = deleteInputSchema.safeParse(input);
			return parsed.success ? defined(parsed.data.paths.map((raw) => globTarget(cwd, raw))) : [];
		}
		case "ast_edit": {
			const parsed = astEditInputSchema.safeParse(input);
			return parsed.success ? defined(parsed.data.paths.map((raw) => globTarget(cwd, raw))) : [];
		}
		default:
			return undefined;
	}
}

export function describeConflict(conflict: LeaseConflict): string {
	const scope = conflict.leased === conflict.path ? `\`${conflict.path}\`` : `\`${conflict.path}\` (under \`${conflict.leased}\`)`;
	return `lease-conflict: ${scope} is leased by \`${conflict.holder}\`, which is still running in this checkout.`;
}

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { z, type ZodLikeSchema } from "@oh-my-pi/omptype/zod";
import { createAgentSession, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { omompTool } from "../../omomp-shared/tool-entry.ts";

const ENTRY = "lcf/state";
const AUDIT = "lcf/audit";
const ROOT = process.env.LCF_WORKTREES ?? path.join(os.tmpdir(), "lcf-worktrees");

const definition = z.object({ language: z.enum(["bash", "bun"]), source: z.string().min(1) });
const checker = z.object({ definition });

type Outputs<S extends readonly ZodLikeSchema<unknown>[]> = { [K in keyof S]: S[K] extends ZodLikeSchema<infer Out> ? Out : never };
function tuple<const S extends readonly ZodLikeSchema<unknown>[]>(schemas: S): { parse(args: unknown[]): Outputs<S> } {
	return {
		parse(args) {
			pre(args.length === schemas.length, `expected ${schemas.length} arguments, got ${args.length}`);
			return schemas.map((schema, index) => {
				const parsed = schema.safeParse(args[index]);
				pre(parsed.success, `argument ${index + 1} has the wrong shape`);
				return parsed.data;
			}) as Outputs<S>;
		},
	};
}
const extAtom = z.union([
	z.object({ kind: z.literal("ExtPasses"), checker }),
	z.object({ kind: z.literal("ExtFails"), checker }),
	z.object({ kind: z.literal("ExtRegressed"), checker, since: z.string() }),
]);
const intAtom = z.union([
	z.object({ kind: z.literal("IntPasses"), checker }),
	z.object({ kind: z.literal("Meets"), claim: z.string().min(1) }),
]);
const goal = z.object({ start: z.string(), internal: z.array(intAtom), external: z.array(extAtom) });
const discharge = z.object({ subject: z.string(), intThm: z.string().nullable(), extThms: z.array(z.string()) });
const intThm = z.object({
	concl: z.object({ subject: z.string(), spec: z.array(intAtom).min(1) }),
	oracles: z.array(z.string()),
});
const extThm = z.object({
	concl: z.object({ after: z.string(), atom: extAtom }),
	evidence: z.array(z.string()).min(1),
});
const goalThm = z.object({ goal, discharge });
const snapshot = z.object({
	parent: z.string().nullable(),
	sessionFile: z.string(),
	entryId: z.string(),
	workspace: z.string(),
	tree: z.string(),
});

const stateEntry = z.union([
	z.object({ kind: z.literal("snapshot"), id: z.string(), value: snapshot }),
	z.object({ kind: z.literal("intThm"), id: z.string(), value: intThm }),
	z.object({ kind: z.literal("extThm"), id: z.string(), value: extThm }),
	z.object({ kind: z.literal("goalOpened"), id: z.string(), value: goal }),
	z.object({ kind: z.literal("goalClosed"), id: z.string(), scope: z.string(), value: goalThm }),
]);

type StateEntry = z.infer<typeof stateEntry>;
type Definition = z.infer<typeof definition>;
type ExtAtom = z.infer<typeof extAtom>;
type IntAtom = z.infer<typeof intAtom>;
type Snapshot = z.infer<typeof snapshot>;
type Goal = z.infer<typeof goal>;
type Discharge = z.infer<typeof discharge>;
type IntThm = z.infer<typeof intThm>;
type ExtThm = z.infer<typeof extThm>;

const canonical = (value: unknown): string =>
	JSON.stringify(value, (_key, inner: unknown) =>
		typeof inner === "object" && inner !== null && !Array.isArray(inner)
			? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
			: inner,
	);
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

class Refused extends Error {}
function pre(holds: boolean, why: string): asserts holds {
	if (!holds) throw new Refused(`precondition: ${why}`);
}

class Store {
	readonly trail = new Map<string, Snapshot>();
	readonly intTheorems = new Map<string, z.infer<typeof intThm>>();
	readonly extTheorems = new Map<string, z.infer<typeof extThm>>();
	readonly goals = new Map<string, Goal>();
	readonly goalTheorems = new Map<string, z.infer<typeof goalThm>>();
	latest: string | undefined;

	apply(entry: StateEntry): void {
		switch (entry.kind) {
			case "snapshot":
				this.trail.set(entry.id, entry.value);
				if (entry.value.parent === null) this.latest = entry.id;
				return;
			case "intThm":
				this.intTheorems.set(entry.id, entry.value);
				return;
			case "extThm":
				this.extTheorems.set(entry.id, entry.value);
				return;
			case "goalOpened":
				this.goals.set(entry.id, entry.value);
				return;
			case "goalClosed":
				this.goals.delete(entry.scope);
				this.goalTheorems.set(entry.id, entry.value);
				return;
			default: {
				const unreachable: never = entry;
				return unreachable;
			}
		}
	}

	snap(id: string): Snapshot {
		const found = this.trail.get(id);
		pre(found !== undefined, `snapshot ${id} is not registered`);
		return found;
	}

	frontier(id: string): void {
		const at = this.snap(id);
		pre(![...this.trail.values()].some((entry) => entry.parent === id), `${id} was already advanced from`);
		pre(at.parent !== null || id === this.latest, `${id} was replaced by the later capture ${this.latest}`);
	}

	descends(src: string, dst: string): boolean {
		for (let at: string | null = dst; at !== null; at = this.trail.get(at)?.parent ?? null) if (at === src) return true;
		return false;
	}
}

async function run(argv: string[], options: { cwd?: string; env?: Record<string, string>; stdin?: string } = {}) {
	const child = Bun.spawn(argv, {
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
		stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	return { code, stdout, stderr };
}

async function git(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
	const result = await run(["git", "-c", "user.name=lcf", "-c", "user.email=lcf@localhost", ...args], { cwd, env });
	if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
	return result.stdout.trim();
}

async function treeOf(workspace: string): Promise<string> {
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "lcf-index-"));
	try {
		const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
		await git(workspace, ["read-tree", "HEAD"], env);
		await git(workspace, ["add", "--all", "--", "."], env);
		return await git(workspace, ["write-tree"], env);
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

type Outcome = "passed" | "failed";

async function sandboxOf(checkout: string): Promise<string> {
	const repo = await fs.realpath(checkout);
	const worktrees = await fs.realpath(ROOT).catch(() => ROOT);
	return [
		"(version 1)",
		"(allow default)",
		`(deny file-read-data file-write* (subpath ${JSON.stringify(repo)}) (subpath ${JSON.stringify(worktrees)}) (with send-signal SIGKILL))`,
		`(allow file-read-data (subpath ${JSON.stringify(path.join(repo, ".git"))}))`,
	].join("");
}

async function execute(def: Definition, checkout: string, input: { workspace: string } | { calls: string }): Promise<{ outcome: Outcome; evidence: string }> {
	const outside = [checkout, await fs.realpath(checkout), ROOT, await fs.realpath(ROOT).catch(() => ROOT)].find((place) => def.source.includes(place));
	if (outside !== undefined) throw new Error(`the checker names ${outside}, which is outside the snapshot; use relative paths`);
	if (def.language === "bash") {
		const parsed = await run(["/bin/bash", "-n", "-c", def.source]);
		if (parsed.code !== 0) throw new Error(`the checker is not valid bash: ${parsed.stderr.trim()}`);
	}
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcf-check-")));
	const copy = path.join(dir, "workspace");
	const verdict = path.join(dir, "verdict");
	try {
		const calls = "calls" in input ? input.calls : undefined;
		if ("workspace" in input) {
			const cloned = await run(["cp", "-cR", `${input.workspace}/`, copy]);
			if (cloned.code !== 0) throw new Error(`copying the snapshot failed: ${cloned.stderr}`);
		} else await fs.mkdir(copy);
		const source = def.language === "bun" && calls !== undefined ? `const calls = JSON.parse(await Bun.stdin.text());\n${def.source}` : def.source;
		const argv = def.language === "bash" ? ["/bin/bash", "-c", source] : ["bun", "--preload", path.join(import.meta.dir, "preload.ts"), "-e", source];
		const started = performance.now();
		const result = await run(["sandbox-exec", "-p", await sandboxOf(checkout), ...argv], { cwd: copy, env: { LCF_VERDICT: verdict }, stdin: calls });
		const said = await Bun.file(verdict).exists();
		const failed = def.language === "bun" ? said : result.code < 126;
		const output = `${result.stdout}${result.stderr}`.trim().replaceAll(copy, ".");
		const evidence = `exit ${result.code} in ${Math.round(performance.now() - started)}ms\n${output.length > 4000 ? `…${output.slice(-4000)}` : output}`;
		if (result.code !== 0 && !failed) throw new Error(`the checker did not run properly: ${evidence}`);
		return { outcome: result.code === 0 ? "passed" : "failed", evidence };
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

type Child = { text: string; sessionFile: string; entryId: string };

async function child(ctx: ExtensionContext, name: string, cwd: string, toolNames: string[], prompt: string): Promise<Child> {
	const parentFile = ctx.sessionManager.getSessionFile();
	if (!parentFile || !ctx.model) throw new Error("the kernel needs a persisted session and a model");
	const sessionFile = path.join(parentFile.replace(/\.jsonl$/, ""), `${name}.jsonl`);
	await fs.mkdir(path.dirname(sessionFile), { recursive: true });
	const sessionManager = await SessionManager.open(sessionFile, undefined, undefined, {
		initialCwd: cwd,
		parentSession: parentFile,
		suppressBreadcrumb: true,
	});
	const { session } = await createAgentSession({
		cwd,
		modelRegistry: ctx.modelRegistry,
		model: ctx.model,
		sessionManager,
		toolNames,
		restrictToolNames: true,
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
		taskDepth: 1,
		agentId: name,
		autoApprove: true,
	});
	let text = "";
	let error: string | undefined;
	const unsubscribe = session.subscribe((event) => {
		if (event.type !== "agent_end") return;
		const last = event.messages.findLast((message) => message.role === "assistant");
		if (last?.role !== "assistant") return;
		error = last.stopReason === "error" ? (last.errorMessage ?? "provider error") : undefined;
		text = last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n").trim();
	});
	try {
		await session.prompt(prompt);
		const entryId = sessionManager.getLeafId();
		if (error !== undefined || entryId === null) throw new Error(`the subagent did not run properly: ${error ?? "its session has no entry"}`);
		return { text, sessionFile, entryId };
	} finally {
		unsubscribe();
		await session.dispose().catch(() => undefined);
	}
}

async function toolCallsOf(at: Snapshot): Promise<{ name: string; arguments: unknown }[]> {
	const text = await Bun.file(at.sessionFile).text();
	const entries = new Map(
		text
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => JSON.parse(line))
			.map((entry) => [entry.id, entry] as const),
	);
	if (!entries.has(at.entryId)) throw new Error(`the session file has no entry ${at.entryId}`);
	const calls: { name: string; arguments: unknown }[][] = [];
	for (let entry = entries.get(at.entryId); entry !== undefined; entry = entries.get(entry.parentId)) {
		if (entry.type !== "message" || entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
		calls.push(
			entry.message.content.flatMap((part: { type: string; name: string; arguments: unknown }) =>
				part.type === "toolCall" ? [{ name: part.name, arguments: part.arguments }] : [],
			),
		);
	}
	return calls.reverse().flat();
}

const params = z.object({
	op: z
		.enum([
			"capture",
			"act",
			"eval",
			"intConcl",
			"intOracles",
			"extConcl",
			"extEvidence",
			"goalConcl",
			"checkInt",
			"judge",
			"conjInt",
			"checkExt",
			"refuteExt",
			"regressedExt",
			"openGoal",
			"closeGoal",
			"land",
			"tree",
		])
		.describe("The kernel operation to run."),
	args: z.string().describe("The operation's arguments as one JSON array."),
});

const RUNNING: Partial<Record<z.infer<typeof params>["op"], true>> = { act: true, eval: true, checkInt: true, judge: true, checkExt: true, refuteExt: true };

export default function lcfKernel(pi: ExtensionAPI): void {
	let store = new Store();
	let next = 0;

	const rebuild = (ctx: ExtensionContext): void => {
		store = new Store();
		next = 0;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
			const parsed = stateEntry.safeParse(entry.data);
			if (!parsed.success) continue;
			store.apply(parsed.data);
			next = Math.max(next, Number(/\d+$/.exec(parsed.data.id)?.[0] ?? 0));
		}
	};
	pi.on("session_start", (_event, ctx) => rebuild(ctx));
	pi.on("session_switch", (_event, ctx) => rebuild(ctx));

	const fresh = (prefix: string): string => `${prefix}${++next}`;
	const commit = (entry: StateEntry): string => {
		pi.appendEntry(ENTRY, entry);
		store.apply(entry);
		return entry.id;
	};
	const audit = (data: Record<string, unknown>): void => pi.appendEntry(AUDIT, { at: Date.now(), ...data });

	const observed = async (id: string): Promise<Snapshot> => {
		const at = store.snap(id);
		const tree = await treeOf(at.workspace);
		if (tree !== at.tree) throw new Refused(`the workspace of ${id} no longer holds the tree it was registered with`);
		return at;
	};

	const checked = async (ctx: ExtensionContext, op: string, def: Definition, id: string) => {
		const at = await observed(id);
		const result = await execute(def, ctx.cwd, { workspace: at.workspace });
		audit({ op, snapshot: id, tree: at.tree, definition: def, outcome: result.outcome });
		return result;
	};

	const judged = async (ctx: ExtensionContext, id: string, claim: string) => {
		const at = await observed(id);
		const done = await child(
			ctx,
			`lcf-${fresh("j")}`,
			at.workspace,
			["read", "grep", "glob"],
			`Judge whether this claim holds for the repository in the working directory. Read what you need. Explain briefly, then end with one line that is exactly VERDICT: yes or VERDICT: no.\n\nClaim: ${claim}`,
		);
		const verdict = /VERDICT:\s*(yes|no)\s*$/i.exec(done.text)?.[1]?.toLowerCase();
		if (verdict === undefined) throw new Error(`the judge gave no verdict: ${done.text}`);
		const holds = verdict === "yes";
		audit({ op: "judge", snapshot: id, claim, passed: holds });
		return { holds, evidence: done.text, oracle: `${ctx.model?.provider}/${ctx.model?.id}` };
	};

	const inspected = async (ctx: ExtensionContext, def: Definition, id: string) => {
		const result = await execute(def, ctx.cwd, { calls: JSON.stringify(await toolCallsOf(store.snap(id))) });
		audit({ op: "checkInt", snapshot: id, definition: def, outcome: result.outcome });
		return result;
	};

	const intOf = (id: string): IntThm => {
		const found = store.intTheorems.get(id);
		pre(found !== undefined, `${id} is no internal theorem`);
		return found;
	};

	const extOf = (id: string): ExtThm => {
		const found = store.extTheorems.get(id);
		pre(found !== undefined, `${id} is no external theorem`);
		return found;
	};

	const operations: Record<z.infer<typeof params>["op"], (ctx: ExtensionContext, args: unknown[]) => Promise<unknown>> = {
		capture: async (ctx) => {
			const sessionFile = ctx.sessionManager.getSessionFile();
			const entryId = ctx.sessionManager.getBranch().findLast((entry) => entry.type !== "custom" || (entry.customType !== ENTRY && entry.customType !== AUDIT))?.id;
			pre(!!sessionFile && !!entryId, "the session has no entry yet");
			for (const [id, at] of store.trail) if (at.sessionFile === sessionFile && at.entryId === entryId) return (store.latest = id);
			return commit({
				kind: "snapshot",
				id: fresh("s"),
				value: { parent: null, sessionFile, entryId, workspace: ctx.cwd, tree: await treeOf(ctx.cwd) },
			});
		},
		act: async (ctx, args) => {
			const [prompt, from] = tuple([z.string().min(1), z.string()]).parse(args);
			const start = await observed(from);
			const id = fresh("s");
			const workspace = path.join(ROOT, path.basename(ctx.sessionManager.getSessionFile() ?? "none", ".jsonl"), id);
			await fs.mkdir(path.dirname(workspace), { recursive: true });
			const base = await git(start.workspace, ["commit-tree", start.tree, "-p", "HEAD", "-m", `lcf ${from}`]);
			await git(start.workspace, ["worktree", "add", "--detach", "--quiet", workspace, base]);
			const done = await child(ctx, `lcf-${id}`, workspace, ["read", "write", "edit", "bash", "grep", "glob"], prompt);
			audit({ op: "act", from, id, reply: done.text });
			commit({
				kind: "snapshot",
				id,
				value: { parent: from, sessionFile: done.sessionFile, entryId: done.entryId, workspace, tree: await treeOf(workspace) },
			});
			return { kind: "Advanced", snapshot: id, reply: done.text };
		},
		eval: async (ctx, args) => {
			const [prompt, caps] = tuple([z.string().min(1), z.object({ read: z.string().optional() })]).parse(args);
			const cwd = caps.read === undefined ? os.tmpdir() : store.snap(caps.read).workspace;
			const done = await child(ctx, `lcf-${fresh("e")}`, cwd, caps.read === undefined ? [] : ["read", "grep", "glob"], prompt);
			audit({ op: "eval" });
			return done.text;
		},
		intConcl: async (_ctx, args) => {
			const [id] = tuple([z.string()]).parse(args);
			return intOf(id).concl;
		},
		intOracles: async (_ctx, args) => {
			const [id] = tuple([z.string()]).parse(args);
			return intOf(id).oracles;
		},
		extConcl: async (_ctx, args) => {
			const [id] = tuple([z.string()]).parse(args);
			return extOf(id).concl;
		},
		extEvidence: async (_ctx, args) => {
			const [id] = tuple([z.string()]).parse(args);
			return extOf(id).evidence;
		},
		goalConcl: async (_ctx, args) => {
			const [id] = tuple([z.string()]).parse(args);
			const found = store.goalTheorems.get(id);
			pre(found !== undefined, `${id} is no goal theorem`);
			return found;
		},
		checkInt: async (ctx, args) => {
			const [by, id] = tuple([checker, z.string()]).parse(args);
			const { outcome, evidence } = await inspected(ctx, by.definition, id);
			if (outcome === "failed") return { kind: "CheckFailed", evidence };
			return commit({
				kind: "intThm",
				id: fresh("i"),
				value: { concl: { subject: id, spec: [{ kind: "IntPasses", checker: by }] }, oracles: [] },
			});
		},
		judge: async (ctx, args) => {
			const [id, claim] = tuple([z.string(), z.string().min(1)]).parse(args);
			const { holds, evidence, oracle } = await judged(ctx, id, claim);
			if (!holds) return { kind: "Unjudged", evidence };
			return commit({
				kind: "intThm",
				id: fresh("i"),
				value: { concl: { subject: id, spec: [{ kind: "Meets", claim }] }, oracles: [oracle] },
			});
		},
		conjInt: async (_ctx, args) => {
			const [a, b] = tuple([z.string(), z.string()]).parse(args);
			return commit({ kind: "intThm", id: fresh("i"), value: conjoined(intOf(a), intOf(b)) });
		},
		checkExt: async (ctx, args) => {
			const [by, id] = tuple([checker, z.string()]).parse(args);
			store.frontier(id);
			const { outcome, evidence } = await checked(ctx, "checkExt", by.definition, id);
			if (outcome === "failed") return { kind: "CheckFailed", evidence };
			return commit({
				kind: "extThm",
				id: fresh("x"),
				value: { concl: { after: id, atom: { kind: "ExtPasses", checker: by } }, evidence: [evidence] },
			});
		},
		refuteExt: async (ctx, args) => {
			const [by, id] = tuple([checker, z.string()]).parse(args);
			store.frontier(id);
			const { outcome, evidence } = await checked(ctx, "refuteExt", by.definition, id);
			if (outcome === "passed") return { kind: "CheckPassed", evidence };
			return commit({
				kind: "extThm",
				id: fresh("x"),
				value: { concl: { after: id, atom: { kind: "ExtFails", checker: by } }, evidence: [evidence] },
			});
		},
		regressedExt: async (_ctx, args) => {
			const [since, red, green] = tuple([z.string(), z.string(), z.string()]).parse(args);
			return commit({ kind: "extThm", id: fresh("x"), value: regressed(store, since, extOf(red), extOf(green)) });
		},
		openGoal: async (_ctx, args) => {
			const [wanted] = tuple([goal]).parse(args);
			store.snap(wanted.start);
			pre(wanted.internal.length + wanted.external.length > 0, "a goal needs at least one requirement");
			pre(
				wanted.external.every((atom) => atom.kind !== "ExtRegressed" || atom.since === wanted.start),
				"a regression requirement starts at the goal's start",
			);
			return commit({ kind: "goalOpened", id: fresh("g"), value: wanted });
		},
		closeGoal: async (_ctx, args) => {
			const [scope, given] = tuple([z.string(), discharge]).parse(args);
			const wanted = store.goals.get(scope);
			pre(wanted !== undefined, `${scope} is no open goal`);
			pre(store.trail.has(given.subject) && store.descends(wanted.start, given.subject), "the subject must descend from the goal's start");
			if (given.intThm !== null) intOf(given.intThm);
			for (const id of given.extThms) extOf(id);
			const missing = missingOf(store, wanted, given);
			if (missing.internal.length + missing.external.length > 0) return { kind: "NotDischarged", ...missing };
			return commit({ kind: "goalClosed", id: fresh("t"), scope, value: { goal: wanted, discharge: given } });
		},
		tree: async (_ctx, args) => {
			const [id] = tuple([z.string()]).parse(args);
			return store.snap(id).tree;
		},
		land: async (ctx, args) => {
			const [id] = tuple([z.string()]).parse(args);
			const at = store.snap(id);
			const here = await treeOf(ctx.cwd);
			const patch = await run(["git", "diff", "--binary", here, at.tree], { cwd: ctx.cwd });
			const applied = await run(["git", "apply", "--whitespace=nowarn", "-"], { cwd: ctx.cwd, stdin: patch.stdout });
			if (patch.stdout !== "" && applied.code !== 0) throw new Error(applied.stderr);
			const tree = await treeOf(ctx.cwd);
			audit({ op: "land", snapshot: id, tree, equal: tree === at.tree });
			if (tree !== at.tree) throw new Error(`the checkout holds ${tree} after landing, not the tree of ${id}`);
			return { snapshot: id, checkoutEqualsSnapshot: true, files: (await git(ctx.cwd, ["diff", "--name-only", here, at.tree])).split("\n").filter(Boolean) };
		},
	};

	pi.registerTool(omompTool({
		name: "lcf",
		label: "LCF kernel",
		description: "Runs one operation of the proof kernel. Orchestration calls it through run.ts in an eval cell.",
		parameters: params,
		loadMode: "essential",
		async execute(_id, raw, _signal, _update, ctx) {
			const { op, args } = params.parse(raw);
			const input = z.array(z.unknown()).parse(JSON.parse(args));
			try {
				const value = await operations[op](ctx, input);
				return { content: [{ type: "text", text: JSON.stringify(value) }], details: { value } };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (RUNNING[op] && !(error instanceof Refused)) {
					const value = { kind: "Fault", evidence: message };
					audit({ op, outcome: "fault", evidence: message });
					return { content: [{ type: "text", text: JSON.stringify(value) }], details: { value } };
				}
				audit({ op, refused: message });
				return { content: [{ type: "text", text: message }], details: { refused: message }, isError: true };
			}
		},
	}));
}

function conjoined(left: IntThm, right: IntThm): IntThm {
	pre(left.concl.subject === right.concl.subject, "both theorems must be about the same snapshot");
	const spec = [...left.concl.spec, ...right.concl.spec.filter((atom) => !left.concl.spec.some((known) => same(known, atom)))];
	return { concl: { subject: left.concl.subject, spec }, oracles: [...new Set([...left.oracles, ...right.oracles])] };
}

function regressed(store: Store, since: string, red: ExtThm, green: ExtThm): ExtThm {
	store.snap(since);
	pre(red.concl.atom.kind === "ExtFails" && green.concl.atom.kind === "ExtPasses", "needs a failure, then a pass");
	pre(same(red.concl.atom.checker, green.concl.atom.checker), "both must come from the same checker definition");
	pre(red.concl.after !== since && red.concl.after !== green.concl.after, "the failure must lie strictly between the start and the pass");
	pre(store.descends(since, red.concl.after) && store.descends(red.concl.after, green.concl.after), "the snapshots must follow one another");
	return {
		concl: { after: green.concl.after, atom: { kind: "ExtRegressed", checker: green.concl.atom.checker, since } },
		evidence: [...new Set([...red.evidence, ...green.evidence])],
	};
}

function missingOf(store: Store, wanted: Goal, given: Discharge): { internal: IntAtom[]; external: ExtAtom[] } {
	const proved = given.intThm === null ? undefined : store.intTheorems.get(given.intThm);
	const spec = proved?.concl.subject === given.subject ? proved.concl.spec : [];
	const witnessed = given.extThms.flatMap((id) => {
		const found = store.extTheorems.get(id);
		return found?.concl.after === given.subject ? [found.concl.atom] : [];
	});
	return {
		internal: wanted.internal.filter((atom) => !spec.some((known) => same(known, atom))),
		external: wanted.external.filter((atom) => !witnessed.some((known) => same(known, atom))),
	};
}

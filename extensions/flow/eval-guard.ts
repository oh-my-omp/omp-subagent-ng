import * as os from "node:os";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { ResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { resolveReadPath } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { parseCommandArgs } from "@oh-my-pi/pi-coding-agent/utils/command-args";
import { astMatch } from "@oh-my-pi/pi-natives";
import { callerSession } from "../_shared/caller-session.ts";
import { createComplexityJudge } from "../_shared/complexity-judge.ts";
import type { DispatchAsk } from "../_shared/dispatch-gates.ts";
import { errorText } from "../_shared/errors.ts";
import { normalizePython, pythonCallee } from "../_shared/eval-python.ts";
import { SWARM_TOOL } from "../_shared/orchestrator.ts";
import { preflightEvalCost } from "./cost-preflight-runner.ts";

export { normalizePython, pythonCallee };

export type Refused = "agent" | "workpool";

const cellSchema = z.object({ language: z.enum(["py", "js"]), code: z.string() }).passthrough();

type Language = z.infer<typeof cellSchema>["language"];

const REFUSED: readonly Refused[] = ["agent", "workpool"];

type Topic = "help://flow/file" | "help://subagent_swarm/brief";

export type Delegator = "flow" | typeof SWARM_TOOL | "none";

type FlowlessDelegator = Exclude<Delegator, "flow">;

const FLOWLESS: Readonly<Record<FlowlessDelegator, { readonly sentence: string; readonly topics: readonly Topic[] }>> = {
	[SWARM_TOOL]: {
		sentence: `This session delegates in swarm mode, where the flow tool is not available: hand subagent work to an orchestrator with the \`${SWARM_TOOL}\` tool.`,
		topics: ["help://subagent_swarm/brief"],
	},
	none: { sentence: "This session has no flow tool to start subagents through.", topics: [] },
};

export function delegatorOf(activeTools: readonly string[]): Delegator {
	if (activeTools.includes("flow")) return "flow";
	if (activeTools.includes(SWARM_TOOL)) return SWARM_TOOL;
	return "none";
}

export type Script = { readonly path: string; readonly code: string };

export type LoadTarget = { readonly kind: "cell"; readonly file: string } | { readonly kind: "line"; readonly file: string };

export type Load = (target: LoadTarget) => Promise<Script | null>;

const GRAMMAR: Readonly<Record<Language, string>> = { py: "python", js: "typescript" };

const STANDALONE_LOAD = /^%load(?:[ \t]+([^\r\n]*))?$/;

async function calledIn(language: Language, code: string): Promise<Refused[]> {
	switch (language) {
		case "js": {
			const found = await Promise.all(
				REFUSED.map(async (name) => {
					const result = await astMatch({
						source: code,
						lang: GRAMMAR.js,
						patterns: [`${name}($$$ARGS)`, `globalThis.${name}($$$ARGS)`],
						limit: 1,
					});
					return result.totalMatches > 0 ? [name] : [];
				}),
			);
			return found.flat();
		}
		case "py": {
			const calls = await astMatch({
				source: code,
				lang: GRAMMAR.py,
				patterns: ["$CALLEE($$$ARGS)"],
				includeMeta: true,
				limit: Number.MAX_SAFE_INTEGER,
			});
			const callees = new Set(calls.matches.map((match) => pythonCallee(match.metaVariables?.CALLEE ?? "")));
			return REFUSED.filter((name) => callees.has(name));
		}
		default: {
			const unreachable: never = language;
			return unreachable;
		}
	}
}

const singleArg = (raw: string): string | null => {
	try {
		const args = parseCommandArgs(raw, { strict: true });
		return args.length === 1 && args[0] ? args[0] : null;
	} catch {
		return null;
	}
};

async function scan(language: Language, code: string, load: Load, seen: Set<string>): Promise<Set<Refused>> {
	const standalone = STANDALONE_LOAD.exec(code.trim());
	if (standalone) {
		const file = singleArg(standalone[1] ?? "");
		const script = file === null ? null : await load({ kind: "cell", file });
		return script === null ? new Set() : included(language, script, load, seen);
	}
	if (language === "js") return new Set(await calledIn("js", code));
	const cell = normalizePython(code);
	const found = new Set(await calledIn("py", cell.code));
	for (const raw of cell.loads) {
		const file = singleArg(raw);
		const script = file === null ? null : await load({ kind: "line", file });
		if (script !== null) for (const name of await included("py", script, load, seen)) found.add(name);
	}
	return found;
}

async function included(language: Language, script: Script, load: Load, seen: Set<string>): Promise<Set<Refused>> {
	if (seen.has(script.path)) return new Set();
	seen.add(script.path);
	if (language === "js") return new Set(await calledIn("js", script.code));
	return scan("py", script.code, load, seen);
}

export async function refusedCalls(language: Language, code: string, load: Load): Promise<Refused[]> {
	const found = await scan(language, code, load, new Set());
	return REFUSED.filter((name) => found.has(name));
}

const listed = (names: readonly Refused[]): string => {
	const shown = names.map((name) => `\`${name}()\``);
	return shown.length < 3 ? shown.join(" and ") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
};

export function refusal(names: readonly Refused[], delegator: Delegator): string {
	const lead = `This eval cell was not run: it calls ${listed(names)} from the eval prelude. Subagents started from an eval cell are cancelled when the cell is interrupted`;
	if (delegator === "flow") return [`${lead}; start them through the flow tool instead:`, "help://flow/file"].join("\n");
	const { sentence, topics } = FLOWLESS[delegator];
	return [`${lead}. ${sentence}`, ...topics].join("\n");
}

export async function inspectEval(toolName: string, input: unknown, load: Load, delegator: Delegator): Promise<string | null> {
	if (toolName !== "eval") return null;
	const cell = cellSchema.safeParse(input);
	if (!cell.success) return null;
	const names = await refusedCalls(cell.data.language, cell.data.code, load);
	return names.length === 0 ? null : refusal(names, delegator);
}

function resolveContext(ctx: ExtensionContext): ResolveContext {
	const session = callerSession(ctx);
	return {
		cwd: ctx.cwd,
		sessionFile: ctx.sessionManager.getSessionFile() ?? undefined,
		sessionId: ctx.sessionManager.getSessionId(),
		settings: session?.settings,
		skills: session?.skills,
		agentRegistry: AgentRegistry.global(),
		localProtocolOptions: ctx.localProtocolOptions,
	};
}

export async function scriptPath(target: LoadTarget, ctx: ExtensionContext): Promise<string | null> {
	switch (target.kind) {
		case "cell": {
			const router = InternalUrlRouter.instance();
			if (router.canHandle(target.file)) return router.requireLocal(target.file, "load", resolveContext(ctx));
			if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target.file) && !target.file.startsWith("file://")) return null;
			return resolveReadPath(target.file, ctx.cwd);
		}
		case "line":
			return path.resolve(ctx.cwd, target.file.replace(/^~(?=$|\/)/, os.homedir()));
		default: {
			const unreachable: never = target;
			return unreachable;
		}
	}
}

const loader =
	(ctx: ExtensionContext): Load =>
	async (target) => {
		try {
			const file = await scriptPath(target, ctx);
			return file === null ? null : { path: file, code: await Bun.file(file).text() };
		} catch {
			return null;
		}
	};

const preflightInputSchema = z.object({ language: z.enum(["py", "js"]).optional(), code: z.string() }).passthrough();

export const unfinishedNote = (why: string): string =>
	`The cost preflight could not finish on this call, so its cost was not fully checked before it ran: ${why}. Keep the number of subagent and model calls it can start small.`;

export function registerEvalGuard(pi: ExtensionAPI, ask?: DispatchAsk): void {
	const judgeFor = createComplexityJudge(pi, ask);
	const notes = new Map<string, string>();
	pi.on("tool_result", (event) => {
		const note = notes.get(event.toolCallId);
		if (note === undefined) return undefined;
		notes.delete(event.toolCallId);
		return { additionalContext: note };
	});
	pi.on("tool_call", async (event, ctx) => {
		try {
			const load = loader(ctx);
			const reason = await inspectEval(event.toolName, event.input, load, delegatorOf(pi.getActiveTools()));
			if (reason !== null) return { block: true, reason };
			if (event.toolName !== "eval") return undefined;
			const parsed = preflightInputSchema.safeParse(event.input);
			if (!parsed.success) return undefined;
			const verdict = await preflightEvalCost({
				language: parsed.data.language ?? "py",
				code: parsed.data.code,
				load,
				ctx,
				judge: judgeFor(ctx),
			});
			if (verdict?.kind === "block") return { block: true, reason: verdict.reason };
			if (verdict?.unfinished !== undefined) notes.set(event.toolCallId, unfinishedNote(verdict.unfinished));
			return undefined;
		} catch (error) {
			pi.logger.warn("flow: the eval guard skipped a cell", { error: errorText(error) });
			return undefined;
		}
	});
}

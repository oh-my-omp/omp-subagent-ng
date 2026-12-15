import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type {
	AgentSession,
	AgentToolResult,
	AgentToolUpdateCallback,
	BeforeSubagentSpawnEvent,
	BeforeSubagentSpawnEventResult,
	ExtensionAPI,
	ExtensionContext,
	TaskItem,
	ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import type { AsyncJob } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import {
	cfgTaskAgentModelOverrides,
	cfgTaskDisabledAgents,
	cfgTaskIsolationApply,
	cfgTaskIsolationEnabled,
} from "@oh-my-pi/pi-coding-agent/task/settings";
import { Shell } from "@oh-my-pi/pi-natives";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import { type AgentRow, type AgentStatus, rowsOf, taskSnapshotSchema } from "../_shared/agent-nodes.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { type Checkout, checkoutOf, recordPassingCheck } from "../_shared/checkout-checks.ts";
import { errorText } from "../_shared/errors.ts";
import type { ForkItem } from "../_shared/fork-item.ts";
import { isOrchestratorRef } from "../_shared/orchestrator.ts";
import { headerCwd, type Inheritance, inheritSourceWorkspace, writeOverlay, writePrepare } from "../_shared/workspace.ts";
import {
	type AgentBox,
	type CommandBox,
	fill,
	isObject,
	type Json,
	type JsonObject,
	jsonOf,
	parseJson,
	type Result,
	shellWord,
	textOf,
} from "./defs.ts";
import { DESCRIPTION, flowTopics, registerFlowTopics } from "./docs.ts";
import { registerEvalGuard } from "./eval-guard.ts";
import { inheritKeptBranch, inheritReleasedPatch, keptTaskBranch } from "./inherit.ts";
import { appendLog, readLog } from "./journal.ts";
import { type Firing, lookup } from "./plan.ts";
import { type FlowDetails, flowLabel, renderFlowCall, renderFlowResult } from "./render.ts";
import { type Allowed, allowedOf, briefOf, commandOutcome, interpret, yieldSchema } from "./session.ts";
import { markSplittable, registerSplitTool, type SplitAnswer, type SplitAsk, serveSplits } from "./split.ts";
import { renderSplitRequest, SPLIT_REQUEST, type SplitDecider, type SplitRequest, type SplitUi, type Verdict } from "./split-request.ts";
import { definitionKey, type Earlier, type Item, type Letter, modelKey, type Outcome, type Phase, partsOf } from "./state.ts";
import { type Command, type Step, Store } from "./store.ts";

const OPS = [
	"define",
	"supply",
	"run",
	"execute",
	"stop",
	"status",
	"value",
	"retract",
	"keep",
	"retry",
	"answer",
	"tell",
	"agree",
	"disagree",
] as const;
type Op = (typeof OPS)[number];

const paramsSchema = z.object({
	op: z
		.enum(OPS)
		.describe(
			"What to do. `define`: add, replace or drop boxes. `supply`: give an outside input its value. `run`: start the flow or resume a stopped one. `execute`: `define`, `supply` every entry of `inputs`, then `run`, in one call that is applied whole or refused whole. `stop`: stop a running flow. `status`: report the whole state. `value`: read stored values. `retract`: remove items or inputs and what was computed from them. `keep`: let stale items stand. `retry`: let failed items fire again unchanged. `answer`: answer an item's raise. `tell`: send a value with a `note` to the sessions of items as a one-time message: a running session gets it now, an item with no running session gets it when its next session starts. `agree`: approve the split a running session asks for; it yields and each part runs as an isolated fork of it. `disagree`: refuse that split; the session continues with your reason.",
		),
	boxes: z
		.union([z.string(), z.record(z.string(), z.unknown())])
		.optional()
		.describe(
			"An object mapping box names to box definitions, or that object as JSON text; `null` drops a box. Required by `define` and `execute`.",
		),
	inputs: z
		.union([z.string(), z.record(z.string(), z.unknown())])
		.optional()
		.describe(
			"With `execute`, optional: an object mapping outside input names to their values, or that object as JSON text; each entry is supplied before the run.",
		),
	noEscape: z
		.boolean()
		.optional()
		.describe(
			"With `define` or `execute`, optional: `true` keeps everything inside the flow (a raise no box answers is not offered to sessions, splits are approved without asking you, `run` needs every input), `false` lifts that; omitted leaves it as it is.",
		),
	name: z.string().optional().describe("Name of the outside input, the `<name>` of `input.<name>`. Required by `supply`."),
	value: z
		.unknown()
		.optional()
		.describe(
			'A JSON value, or a string holding JSON text: a string is always read as JSON text, so the string `#12` is written `"\\"#12\\""` and null `"null"`. Required by `supply` (the input\'s value), by `answer` (the answer to the raise) and by `tell` (the value the message carries).',
		),
	keys: z
		.array(z.string())
		.optional()
		.describe(
			"Keys as verdicts print them: an item (`scout`, `work#1`, `answer<work#1@1>`), and for `retract` and `value` also `input.<name>`; `value` and `tell` take a box name too, `tell` meaning every item of the box with a session running or still to run. Required by `value`, `retract`, `keep`, `retry` and `tell`; `answer`, `agree` and `disagree` take exactly one, the item whose session raised or asks to split.",
		),
	reason: z
		.string()
		.optional()
		.describe(
			"With `stop`, optional: why the flow is stopped, recorded with the stop. With `disagree`, required: why the split is refused; the session that asked continues with it.",
		),
	note: z
		.string()
		.optional()
		.describe(
			"With `tell`, required: what the value is, where it comes from and why the session gets it; the session reads it above the value.",
		),
});
type Params = z.infer<typeof paramsSchema>;

const progressSchema = z.object({ progress: z.array(z.object({ id: z.string() }).passthrough()) }).passthrough();

type Request =
	| { readonly kind: "command"; readonly command: Command }
	| { readonly kind: "execute"; readonly steps: readonly Step[] }
	| { readonly kind: "status" }
	| { readonly kind: "value"; readonly keys: readonly string[] }
	| { readonly kind: "decide"; readonly key: string; readonly verdict: Verdict };

type Field = "boxes" | "inputs" | "noEscape" | "name" | "value" | "keys" | "reason" | "note";

const FIELDS: Record<Op, Partial<Record<Field, "required" | "optional">>> = {
	define: { boxes: "required", noEscape: "optional" },
	supply: { name: "required", value: "required" },
	run: {},
	execute: { boxes: "required", inputs: "optional", noEscape: "optional" },
	stop: { reason: "optional" },
	status: {},
	value: { keys: "required" },
	retract: { keys: "required" },
	keep: { keys: "required" },
	retry: { keys: "required" },
	answer: { keys: "required", value: "required" },
	tell: { keys: "required", value: "required", note: "required" },
	agree: { keys: "required" },
	disagree: { keys: "required", reason: "required" },
};

export const requestOf = (raw: unknown): Result<Request> => parseRequest(paramsSchema.parse(raw));

function parseRequest(params: Params): Result<Request> {
	const problems: string[] = [];
	const allowed = FIELDS[params.op];
	for (const field of ["boxes", "inputs", "noEscape", "name", "value", "keys", "reason", "note"] as const) {
		if (params[field] !== undefined && allowed[field] === undefined) problems.push(`\`${field}\` does not belong to \`${params.op}\``);
		if (params[field] === undefined && allowed[field] === "required") problems.push(`\`${params.op}\` needs \`${field}\``);
	}
	const json = (field: "boxes" | "inputs" | "value"): Json | undefined => {
		if (params[field] === undefined) return undefined;
		const parsed = jsonOf(params[field]);
		if (parsed.ok) return parsed.value;
		problems.push(...parsed.problems.map((problem) => `\`${field}\`: ${problem}`));
		return undefined;
	};
	const objectOf = (field: "boxes" | "inputs", shape: string): JsonObject => {
		const value = json(field);
		if (value === undefined) return {};
		if (isObject(value)) return value;
		problems.push(`\`${field}\` is a JSON object of ${shape}`);
		return {};
	};
	const defineOf = (): Command => ({
		kind: "define",
		boxes: objectOf("boxes", "box names to boxes"),
		...(params.noEscape === undefined ? {} : { noEscape: params.noEscape }),
	});
	const keys = params.keys ?? [];
	const command = (value: Command): Request => ({ kind: "command", command: value });
	let request: Request;
	switch (params.op) {
		case "define":
			request = command(defineOf());
			break;
		case "execute": {
			const define = defineOf();
			const supplies = Object.entries(objectOf("inputs", "input names to values")).map(
				([name, value]): Step => ({ label: `supply ${name}`, command: { kind: "supply", name, value } }),
			);
			request = { kind: "execute", steps: [{ label: "define", command: define }, ...supplies, { label: "run", command: { kind: "run" } }] };
			break;
		}
		case "supply":
			request = command({ kind: "supply", name: params.name ?? "", value: json("value") ?? null });
			break;
		case "run":
			request = command({ kind: "run" });
			break;
		case "stop":
			request = command({
				kind: "stop",
				reason: params.reason === undefined ? "stopped by the caller" : `stopped by the caller: ${params.reason}`,
			});
			break;
		case "status":
			request = { kind: "status" };
			break;
		case "value":
			request = { kind: "value", keys };
			break;
		case "retract":
			request = command({ kind: "retract", keys });
			break;
		case "keep":
			request = command({ kind: "keep", keys });
			break;
		case "retry":
			request = command({ kind: "retry", keys });
			break;
		case "answer":
			if (keys.length !== 1) problems.push("`answer` takes exactly one key");
			request = command({ kind: "answer", key: keys[0] ?? "", value: json("value") ?? null });
			break;
		case "tell":
			request = command({ kind: "tell", keys, note: params.note ?? "", value: json("value") ?? null });
			break;
		case "agree":
			if (keys.length !== 1) problems.push("`agree` takes exactly one key");
			request = { kind: "decide", key: keys[0] ?? "", verdict: { kind: "agree" } };
			break;
		case "disagree": {
			if (keys.length !== 1) problems.push("`disagree` takes exactly one key");
			const reason = params.reason?.trim() ?? "";
			request = { kind: "decide", key: keys[0] ?? "", verdict: { kind: "disagree", reason } };
			break;
		}
		default: {
			const unreachable: never = params.op;
			return unreachable;
		}
	}
	return problems.length > 0 ? { ok: false, problems } : { ok: true, value: request };
}

type Running = { readonly key: string; readonly attempt: number; readonly abort: AbortController };

type SplitState =
	| { readonly kind: "none" }
	| {
			readonly kind: "asked";
			readonly parts: readonly Json[];
			readonly answer: (answer: SplitAnswer) => void;
	  }
	| { readonly kind: "approved"; readonly parts: readonly Json[] };

export type Live = {
	readonly key: string;
	readonly attempt: number;
	readonly box: AgentBox;
	readonly allowed: Allowed;
	split: SplitState;
};

export type Flow = {
	readonly id: string;
	readonly store: Store;
	readonly dir: string;
	readonly running: Map<string, Running>;
	readonly live: Map<string, Live>;
	kick: () => void;
	driving: boolean;
};

type Prepared = {
	readonly overlay: string | undefined;
	readonly model: string | string[] | undefined;
	readonly prepare: string | undefined;
	readonly splittable: boolean;
};

type Runtime = {
	readonly pi: ExtensionAPI;
	readonly flows: Map<string, Flow>;
	readonly spawns: Map<string, Prepared>;
	ui: SplitUi | undefined;
};

export type Send = (...message: Parameters<ExtensionAPI["sendMessage"]>) => void;

type Jobs = NonNullable<AgentSession["asyncJobManager"]>;

export type JobOf = (session: string) => AsyncJob | undefined;

const spawnId = (dir: string, name: string): string => `${dir}\n${name}`;

async function flowOf(rt: Runtime, parent: AgentSession): Promise<Flow> {
	await parent.sessionManager.ensureOnDisk();
	await parent.sessionManager.flush();
	const sessionFile = parent.sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("a flow needs a persisted session");
	const known = rt.flows.get(sessionFile);
	if (known) return known;
	const dir = sessionFile.slice(0, -".jsonl".length);
	const file = path.join(dir, "flow.jsonl");
	const log = readLog(file);
	const store = new Store(log, (action) => appendLog(file, action));
	if (log.length > 0) store.recover();
	const flow: Flow = { id: sessionFile, store, dir, running: new Map(), live: new Map(), kick: () => {}, driving: false };
	rt.flows.set(sessionFile, flow);
	return flow;
}

const markOfData = (data: unknown): string => createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 12);

type Agents = {
	readonly marks: Record<string, string | null>;
	readonly models: ReadonlyMap<string, string | string[]>;
};

async function lookUpAgents(parent: AgentSession, names: readonly string[]): Promise<Agents> {
	const marks: Record<string, string | null> = {};
	const models = new Map<string, string | string[]>();
	if (names.length === 0) return { marks, models };
	const { agents } = await discoverAgents(parent.sessionManager.getCwd(), os.homedir(), parent.effectiveExtensionRoots);
	const definitions = [...agents, ...parent.getSessionAgents()];
	const disabled = cfgTaskDisabledAgents.get(parent.settings);
	const overrides = cfgTaskAgentModelOverrides.get(parent.settings);
	for (const name of names) {
		const definition = disabled.includes(name) ? undefined : getAgent(definitions, name);
		const model = definition ? (overrides[name] ?? definition.model) : undefined;
		if (model !== undefined) models.set(name, model);
		marks[definitionKey(name)] = definition
			? markOfData([definition.systemPrompt, definition.tools ?? null, definition.thinkingLevel ?? null])
			: null;
		marks[modelKey(name)] = definition ? markOfData(model ?? null) : null;
	}
	return { marks, models };
}

const agentsIn = (boxes: Readonly<Record<string, Json>>): string[] =>
	Object.values(boxes).flatMap((box) =>
		isObject(box) ? [box.agent, box.model].flatMap((name) => (typeof name === "string" ? [name] : [])) : [],
	);

const boardOf = (flow: Flow, key: string): string => path.join(flow.dir, "flow-boards", `${encodeURIComponent(key)}.md`);

function pruneBoards(flow: Flow): void {
	const dir = path.join(flow.dir, "flow-boards");
	if (!fs.existsSync(dir)) return;
	for (const file of fs.readdirSync(dir)) {
		const key = decodeURIComponent(file.slice(0, -".md".length));
		if (!(key in flow.store.state.items)) fs.rmSync(path.join(dir, file), { force: true });
	}
}

async function inheritFrom(parent: AgentSession, flow: Flow, earlier: Earlier): Promise<Inheritance | undefined> {
	if (earlier.yielded && cfgTaskIsolationApply.get(parent.settings)) return undefined;
	const callerCwd = parent.sessionManager.getCwd();
	const kept = await keptTaskBranch(earlier.session, callerCwd);
	if (kept !== undefined) return inheritKeptBranch(kept, callerCwd);
	const released = await inheritReleasedPatch(path.join(flow.dir, `${earlier.session}.patch`), callerCwd);
	if (released) return released;
	const ref = AgentRegistry.global().get(earlier.session);
	const file = ref?.sessionFile ?? path.join(flow.dir, `${earlier.session}.jsonl`);
	const cwd = await headerCwd(file);
	if (cwd === undefined) return undefined;
	const open = await inheritSourceWorkspace(
		{ id: earlier.session, file, cwd, running: ref?.status === "running", handedBack: false },
		callerCwd,
	);
	return open.kind === "rejected" && open.code === "source-not-isolated" ? undefined : open;
}

const failed = (name: string, reason: string): Outcome => ({ kind: "failed", name, reason });
const clip = (text: string): string => (text.length > 600 ? `${text.slice(0, 600)}…` : text);

function outcomeOfJob(box: AgentBox, allowed: Allowed, job: AsyncJob, session: string, approved: readonly Json[] | undefined): Outcome {
	const where = `history://${session}`;
	const structured = job.structured;
	switch (job.status) {
		case "cancelled":
			return { kind: "cancelled" };
		case "completed": {
			if (structured?.status !== "valid" || !Object.hasOwn(structured, "data")) {
				if (structured?.status === "invalid")
					return failed("schema", `${structured.error ?? "the yielded object does not match the schema"} (${where})`);
				return failed("protocol", `the session ended without yielding an object (${where})`);
			}
			const data = parseJson(JSON.stringify(structured.data ?? null));
			return data.ok ? interpret(box, allowed, data.value, approved) : failed("protocol", `${data.problems.join("; ")} (${where})`);
		}
		case "failed":
			if (structured?.status === "invalid")
				return failed("schema", `${structured.error ?? "the yielded object does not match the schema"} (${where})`);
			return failed("session", `${clip(job.errorText ?? "the session failed")} (${where})`);
		case "running":
			return failed("host", `the job of ${where} was reported settled while running`);
		default: {
			const unreachable: never = job.status;
			return unreachable;
		}
	}
}

const sessionName = (firing: Firing): string =>
	`Flow${firing.key.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 20)}_s${firing.attempt}_${randomUUID().slice(0, 4)}`;

async function runAgent(
	rt: Runtime,
	parent: AgentSession,
	flow: Flow,
	box: AgentBox,
	firing: Firing,
	signal: AbortSignal,
): Promise<Outcome> {
	if (box.isolated === true && !cfgTaskIsolationEnabled.get(parent.settings)) {
		return failed("spawn", "the box is `isolated`, and this session does not allow isolated subagents (`task.isolation.enabled`)");
	}
	const forkOf = firing.continuation?.kind === "part" ? firing.earlier?.session : undefined;
	if (firing.continuation?.kind === "part" && forkOf === undefined) {
		return failed("spawn", "the part has no splitting session to fork");
	}
	let model: string | string[] | undefined;
	if (box.model !== undefined && forkOf === undefined) {
		model = (await lookUpAgents(parent, [box.model])).models.get(box.model);
		if (model === undefined) return failed("spawn", `agent \`${box.model}\` has no model setting of its own to use`);
	}
	let overlay: string | undefined;
	if (box.isolated === true && firing.earlier) {
		const inherited = await inheritFrom(parent, flow, firing.earlier);
		if (inherited?.kind === "rejected") {
			return failed(
				"workspace",
				`the work of the earlier session ${firing.earlier.session} cannot be carried over (${inherited.code}): ${inherited.detail}`,
			);
		}
		if (inherited?.patch) overlay = inherited.patch;
	}
	const board = boardOf(flow, firing.key);
	fs.mkdirSync(path.dirname(board), { recursive: true });
	if (!fs.existsSync(board)) fs.writeFileSync(board, "");

	const name = sessionName(firing);
	const allowed = allowedOf(flow.store.state, box, firing);
	const task = briefOf(box, firing, allowed, { board, inherited: overlay !== undefined });
	const outputSchema = yieldSchema(box, allowed);
	let launch: Launch;
	if (forkOf === undefined) {
		const item: TaskItem = {
			name,
			agent: box.agent,
			task,
			solutionSpace: "as the assignment states",
			outputSchema,
			schemaMode: "strict",
			...(box.isolated === undefined ? {} : { isolated: box.isolated }),
		};
		launch = { tool: "task", item };
	} else {
		const item: ForkItem = {
			name,
			from: forkOf,
			agent: undefined,
			task,
			workspace: "isolated_from_caller",
			shake: false,
			effort: undefined,
			outputSchema,
			schemaMode: "strict",
		};
		launch = { tool: "fork_task", item };
	}
	const prepared = spawnId(flow.dir, name);
	const prepare = box.prepare === undefined ? undefined : fill(box.prepare, firing.inputs, shellWord);
	rt.spawns.set(prepared, { overlay, model, prepare, splittable: allowed.split });
	try {
		return await spawnAndWait(parent, flow, box, allowed, firing, launch, signal);
	} finally {
		rt.spawns.delete(prepared);
	}
}

type Launch = { readonly tool: "task"; readonly item: TaskItem } | { readonly tool: "fork_task"; readonly item: ForkItem };

async function spawnAndWait(
	parent: AgentSession,
	flow: Flow,
	box: AgentBox,
	allowed: Allowed,
	firing: Firing,
	launch: Launch,
	signal: AbortSignal,
): Promise<Outcome> {
	const tool = parent.getToolByName(launch.tool);
	const manager = parent.asyncJobManager;
	if (!tool || !manager) return failed("spawn", `the \`${launch.tool}\` tool or background jobs are unavailable in this session`);
	const result = await tool
		.execute(`flow-${randomUUID()}`, {
			context: "One session of a flow of small assignments. The assignment is complete in itself.",
			tasks: [launch.item],
		})
		.catch((error: unknown) => errorText(error));
	if (typeof result === "string") return failed("spawn", clip(result));
	const progress = progressSchema.safeParse(result.details);
	const id = progress.success ? progress.data.progress[0]?.id : undefined;
	const job = id === undefined ? undefined : manager.getJob(id);
	if (id === undefined || !job) {
		const said = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		return failed("spawn", clip(said || `the \`${launch.tool}\` tool started no background job`));
	}
	manager.acknowledgeDeliveries([id]);
	const session = job.agentId ?? id;
	flow.store.spawned(firing.key, firing.attempt, session);
	const live: Live = { key: firing.key, attempt: firing.attempt, box, allowed, split: { kind: "none" } };
	flow.live.set(session, live);
	await deliverMail(flow, postVia(parent), firing.key);
	const cancel = (): void => {
		manager.cancel(id);
	};
	if (signal.aborted) cancel();
	else signal.addEventListener("abort", cancel, { once: true });
	await job.promise;
	signal.removeEventListener("abort", cancel);
	flow.live.delete(session);
	const outcome = outcomeOfJob(box, allowed, job, session, live.split.kind === "approved" ? live.split.parts : undefined);
	const yieldedCleanly =
		outcome.kind === "done" ||
		outcome.kind === "raise" ||
		outcome.kind === "split" ||
		(job.status === "failed" && job.structured?.status === "valid");
	if (!yieldedCleanly) return outcome;
	if (box.isolated !== false && cfgTaskIsolationApply.get(parent.settings)) {
		const kept = await keptTaskBranch(session, parent.sessionManager.getCwd());
		if (kept !== undefined) {
			return failed(
				"workspace",
				`the session yielded, but OMP kept its changes on branch \`${kept}\` instead of merging them into your checkout, which may be left half-updated (\`git status\`); the item's next session starts from that branch (history://${session})`,
			);
		}
	}
	const refusal = handBackFailure(job.errorText ?? job.resultText ?? "");
	if (refusal === undefined) return outcome;
	return failed(
		"workspace",
		`the session yielded, but OMP did not get its changes into your checkout, which may be left half-updated (\`git status\`). OMP says: ${clip(refusal)} (history://${session})`,
	);
}

export type Post = (session: string, content: string) => Promise<string | undefined>;

export const letterText = (key: string, letter: Letter): string =>
	[`Message #${letter.id} from the author of this flow to item \`${key}\`:`, letter.note, "", textOf(letter.value)].join("\n");

export async function deliverMail(flow: Flow, post: Post, key?: string): Promise<string[]> {
	const lines: string[] = [];
	const sessions = [...flow.live.entries()].filter(([, live]) => key === undefined || live.key === key);
	await Promise.all(
		sessions.map(async ([session, live]) => {
			const letters = flow.store.state.mail[live.key] ?? [];
			if (letters.length === 0) return;
			flow.store.delivered(
				live.key,
				session,
				letters.map((letter) => letter.id),
			);
			for (const letter of letters) {
				const problem = await post(session, letterText(live.key, letter));
				if (problem === undefined) {
					lines.push(`told ${live.key}: message #${letter.id} delivered to session ${session}`);
					continue;
				}
				flow.store.requeue(live.key, letter);
				lines.push(
					`told ${live.key}: message #${letter.id} did not reach session ${session} (${clip(problem)}); it waits for the item's next session`,
				);
			}
		}),
	);
	return lines.sort();
}

const postVia =
	(parent: AgentSession): Post =>
	async (session, content) => {
		const write = parent.getToolByName("write");
		if (!write) return "the `write` tool is not registered in this session";
		try {
			const result = await write.execute(`flow-tell-${randomUUID()}`, { path: `agent://${session}`, content });
			if (!result.isError) return undefined;
			return result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") || "the write was refused";
		} catch (error) {
			return errorText(error);
		}
	};

function handBackFailure(resultText: string): string | undefined {
	const open = resultText.lastIndexOf("<merge-summary>");
	const close = resultText.indexOf("</merge-summary>", open);
	if (open < 0 || close < 0) return undefined;
	const summary = resultText.slice(open + "<merge-summary>".length, close);
	const plain = summary.replaceAll("&lt;", "<");
	if (!plain.includes("<system-notification>")) return undefined;
	return plain.replace(/<\/?system-notification>/g, "").trim();
}

async function orchestratorCheckout(rt: Runtime, parent: AgentSession, cwd: string): Promise<Checkout | undefined> {
	const id = parent.getAgentId();
	const ref = id === undefined ? undefined : AgentRegistry.global().get(id);
	if (ref === undefined || !isOrchestratorRef(ref)) return undefined;
	try {
		return await checkoutOf(cwd);
	} catch (error) {
		rt.pi.logger.warn("flow: reading the checkout a command box checks failed", { error: errorText(error) });
		return undefined;
	}
}

async function runCommand(rt: Runtime, parent: AgentSession, box: CommandBox, firing: Firing, signal: AbortSignal): Promise<Outcome> {
	const command = fill(box.command, firing.inputs, shellWord);
	const cwd = parent.sessionManager.getCwd();
	const checkout = await orchestratorCheckout(rt, parent, cwd);
	let output = "";
	const result = await new Shell().run({ command, cwd, signal }, (error, chunk) => {
		if (error === null) output += chunk;
	});
	const outcome = commandOutcome(box, {
		exitCode: result.exitCode ?? undefined,
		timedOut: result.timedOut,
		cancelled: result.cancelled,
		output,
	});
	const sessionFile = parent.sessionManager.getSessionFile();
	if (checkout !== undefined && outcome.kind === "done" && sessionFile) {
		await recordPassingCheck(sessionFile, { box: firing.box, command, checkout }).catch((error: unknown) =>
			rt.pi.logger.warn("flow: recording a passing command box failed", { error: errorText(error) }),
		);
	}
	return outcome;
}

function withBoard(flow: Flow, box: AgentBox, firing: Firing): Firing {
	const source = partsOf(firing.key).source;
	if (!source) return firing;
	const inputs: Record<string, Json> = { ...firing.inputs };
	for (const [input, ref] of Object.entries(box.inputs)) {
		const raise = inputs[input];
		if (ref.source.kind === "raise" && raise !== undefined && isObject(raise))
			inputs[input] = { ...raise, board: boardOf(flow, source.key) };
	}
	return { ...firing, inputs };
}

async function beforeSubagentSpawn(
	rt: Runtime,
	event: BeforeSubagentSpawnEvent,
	ctx: ExtensionContext,
): Promise<BeforeSubagentSpawnEventResult | undefined> {
	const parentFile = ctx.sessionManager.getSessionFile();
	if (event.invocationKind !== "task" || !event.spawnKey || !parentFile) return;
	const dir = parentFile.slice(0, -".jsonl".length);
	const id = spawnId(dir, event.spawnKey.slice(event.spawnKey.lastIndexOf(".") + 1));
	const prepared = rt.spawns.get(id);
	if (!prepared) return;
	rt.spawns.delete(id);
	const childFile = path.join(dir, `${event.spawnKey}.jsonl`);
	try {
		if (prepared.overlay !== undefined) await writeOverlay(childFile, prepared.overlay);
		if (prepared.prepare !== undefined) await writePrepare(childFile, prepared.prepare);
		if (prepared.splittable) await markSplittable(childFile);
	} catch (error) {
		return { block: true, reason: `flow: handing the new session what was prepared for it failed: ${errorText(error)}` };
	}
	return prepared.model === undefined ? undefined : { model: prepared.model };
}

async function fire(rt: Runtime, parent: AgentSession, flow: Flow, firing: Firing): Promise<void> {
	const id = `${firing.key}@${firing.attempt}`;
	const abort = new AbortController();
	flow.running.set(id, { key: firing.key, attempt: firing.attempt, abort });
	let outcome: Outcome;
	try {
		const box = flow.store.state.boxes[firing.box];
		if (!box) outcome = { kind: "cancelled" };
		else if (box.kind === "agent") outcome = await runAgent(rt, parent, flow, box, withBoard(flow, box, firing), abort.signal);
		else outcome = await runCommand(rt, parent, box, firing, abort.signal);
	} catch (error) {
		rt.pi.logger.warn("flow: a firing threw", { key: firing.key, error: errorText(error) });
		outcome = failed("host", errorText(error));
	}
	flow.running.delete(id);
	flow.store.settle(firing.key, firing.attempt, outcome);
	flow.kick();
}

async function drive(rt: Runtime, parent: AgentSession, flow: Flow): Promise<void> {
	for (;;) {
		const { promise: kicked, resolve } = Promise.withResolvers<void>();
		flow.kick = resolve;
		for (const firing of flow.store.advance()) void fire(rt, parent, flow, firing);
		const orphans = flow.store.orphans([...flow.running.values()]);
		for (const orphan of orphans) flow.running.get(`${orphan.key}@${orphan.attempt}`)?.abort.abort();
		if (flow.store.state.mode.kind !== "running" && flow.running.size === 0) return;
		await kicked;
	}
}

export function claimSplit(send: Send, flow: Flow, ask: SplitAsk, answer: (answer: SplitAnswer) => void): boolean {
	const live = flow.live.get(ask.session);
	if (!live) return false;
	const refuse = (reason: string): true => {
		answer({ kind: "refused", reason });
		return true;
	};
	if (!live.allowed.split) return refuse("this session's box allows it no further split");
	if (live.split.kind === "asked") return refuse("an earlier split request of this session is still waiting for the author");
	if (live.split.kind === "approved")
		return refuse('the author already agreed to a split of this session; yield `{"status": "split", …}` now');
	const parts: Json[] = [];
	for (const [index, text] of ask.parts.entries()) {
		const parsed = parseJson(text);
		if (!parsed.ok) return refuse(`piece ${index + 1} is not JSON text: ${parsed.problems.join("; ")}`);
		parts.push(parsed.value);
	}
	if (parts.length < 2) return refuse("a split needs at least two pieces");
	if (flow.store.state.noEscape) {
		live.split = { kind: "approved", parts };
		answer({ kind: "agreed" });
		return true;
	}
	live.split = { kind: "asked", parts, answer };
	answer({ kind: "waiting" });
	const details: SplitRequest = {
		flow: flow.id,
		key: live.key,
		session: ask.session,
		details: ask.details,
		parts: parts.map((part) => JSON.stringify(part)),
	};
	send(
		{ customType: SPLIT_REQUEST, content: splitNotice(live, ask.session, parts, ask.details), display: true, details },
		{ deliverAs: "aside", triggerTurn: true },
	);
	return true;
}

function splitNotice(live: Live, session: string, parts: readonly Json[], details: string): string {
	return [
		`Flow item \`${live.key}\` (session \`${session}\`, history://${session}) asks to split its assignment into ${parts.length} parts. The session is blocked until you answer.`,
		"",
		"Details from the session:",
		details,
		"",
		"Parts, each taking the place of the item's fanned input:",
		...parts.map((part, index) => `${index + 1}. ${JSON.stringify(part)}`),
		"",
		`Answer with the \`flow\` tool: op \`agree\` with keys ["${live.key}"], or op \`disagree\` with keys ["${live.key}"] and a \`reason\`. On agree the session yields, and each part runs as an isolated fork of it; on disagree the session continues with your reason.`,
	].join("\n");
}

function waitingSplits(flow: Flow): string[] {
	return [...flow.live.entries()].flatMap(([session, live]) =>
		live.split.kind === "asked"
			? [`split asked: ${live.key} (session ${session}) into ${live.split.parts.length} parts, waiting for \`agree\` or \`disagree\``]
			: [],
	);
}

export function decide(flow: Flow, key: string, verdict: Verdict): Result<string> {
	const live = [...flow.live.values()].find((candidate) => candidate.key === key);
	if (live?.split.kind !== "asked") return { ok: false, problems: [`no split request of \`${key}\` is waiting for an answer`] };
	const { parts, answer } = live.split;
	switch (verdict.kind) {
		case "agree":
			live.split = { kind: "approved", parts };
			answer({ kind: "agreed" });
			return {
				ok: true,
				value: `agreed: ${key} yields its split, and each of its ${parts.length} parts runs as an isolated fork of its session`,
			};
		case "disagree":
			live.split = { kind: "none" };
			answer({ kind: "disagreed", reason: verdict.reason });
			return { ok: true, value: `disagreed: ${key} continues its session with your reason` };
		default: {
			const unreachable: never = verdict;
			return unreachable;
		}
	}
}

function phaseStatus(phase: Phase): AgentStatus {
	switch (phase.kind) {
		case "running":
			return "running";
		case "done":
		case "raised":
		case "split":
		case "reopened":
			return "done";
		case "failed":
		case "retry":
			return "failed";
		case "cancelled":
			return "aborted";
		default: {
			const unreachable: never = phase;
			return unreachable;
		}
	}
}

function jobStatus(job: AsyncJob, row: AgentRow | undefined): AgentStatus {
	switch (job.status) {
		case "running":
			return row?.status ?? "running";
		case "completed":
			return "done";
		case "failed":
			return "failed";
		case "cancelled":
			return "aborted";
		default: {
			const unreachable: never = job.status;
			return unreachable;
		}
	}
}

function sessionRow(item: Item, session: string, job: AsyncJob | undefined): AgentRow {
	const snapshot = job === undefined ? undefined : taskSnapshotSchema.safeParse(job.latestDetails);
	const rows = snapshot?.success ? rowsOf(snapshot.data) : [];
	const row = rows.find((candidate) => candidate.id === session) ?? (rows.length === 1 ? rows[0] : undefined);
	const status = job === undefined ? phaseStatus(item.phase) : jobStatus(job, row);
	return { ...row, id: session, task: item.key, assignment: undefined, status };
}

export function flowAgents(flow: Flow, jobOf: JobOf): AgentRow[] {
	return Object.values(flow.store.state.items).flatMap((item) => {
		const session = item.session ?? item.last?.session;
		return session === undefined ? [] : [sessionRow(item, session, jobOf(session))];
	});
}

function jobsOf(manager: Jobs | undefined): JobOf {
	return (session) => manager?.getJob(session) ?? manager?.getAllJobs().find((job) => job.agentId === session);
}

function ensureDriver(rt: Runtime, parent: AgentSession, flow: Flow): string | undefined {
	if (flow.driving) {
		flow.kick();
		return undefined;
	}
	const manager = parent.asyncJobManager;
	if (!manager) throw new Error("background jobs are unavailable in this session");
	flow.driving = true;
	try {
		return manager.register(
			"task",
			"flow",
			async ({ signal }) => {
				const cancelled = (): void => {
					flow.store.submit({ kind: "stop", reason: "the flow's job was cancelled" });
					flow.kick();
				};
				signal.addEventListener("abort", cancelled, { once: true });
				const splits = serveSplits((ask, answer) =>
					claimSplit((message, options) => rt.pi.sendMessage(message, options), flow, ask, answer),
				);
				try {
					await drive(rt, parent, flow);
					return flow.store.changes().join("\n");
				} finally {
					splits.close();
					signal.removeEventListener("abort", cancelled);
					flow.driving = false;
				}
			},
			{ id: "flow", ownerId: parent.getAgentId() },
		);
	} catch (error) {
		flow.driving = false;
		throw error;
	}
}

async function executeFlow(
	rt: Runtime,
	_toolCallId: string,
	rawParams: unknown,
	_signal: AbortSignal | undefined,
	_onUpdate: AgentToolUpdateCallback<unknown> | undefined,
	ctx: ExtensionContext,
): Promise<AgentToolResult<unknown>> {
	const refuse = (refusals: readonly string[], lines: readonly string[] = []): AgentToolResult<unknown> => ({
		content: [{ type: "text" as const, text: [...refusals.map((refusal) => `refused: ${refusal}`), ...lines].join("\n") }],
		details: { accepted: false, refusals: [...refusals] } satisfies FlowDetails,
		isError: true,
	});
	try {
		const request = requestOf(rawParams);
		if (!request.ok) return refuse(request.problems);
		const parent = callerSession(ctx);
		if (!parent) return refuse(["could not resolve the calling session in the agent registry"]);
		const flow = await flowOf(rt, parent);
		const store = flow.store;
		const reply = (lines: readonly string[], details: Readonly<Record<string, Json>>): AgentToolResult<unknown> => ({
			content: [{ type: "text" as const, text: lines.join("\n") }],
			details: { ...details, agents: flowAgents(flow, jobsOf(parent.asyncJobManager)) },
		});
		const commands =
			request.value.kind === "command"
				? [request.value.command]
				: request.value.kind === "execute"
					? request.value.steps.map((step) => step.command)
					: [];
		const mentioned = commands.flatMap((command) => (command.kind === "define" ? agentsIn(command.boxes) : []));
		store.observe((await lookUpAgents(parent, [...new Set([...store.agentNames(), ...mentioned])])).marks);
		const driven = (): string => {
			const job = ensureDriver(rt, parent, flow);
			return job === undefined
				? "The flow is already being driven in the background."
				: `The flow runs in the background as job \`${job}\`; its verdict is delivered to you when it stops or comes to rest. End your turn rather than waiting for its sessions.`;
		};
		const noJobs = "a flow runs as a background job; this session has no background job manager";

		switch (request.value.kind) {
			case "status":
				return reply([...store.everything(), ...waitingSplits(flow)], { accepted: true, mode: store.state.mode.kind });
			case "decide": {
				const decided = decide(flow, request.value.key, request.value.verdict);
				return decided.ok ? reply([decided.value], { accepted: true }) : refuse(decided.problems);
			}
			case "value": {
				const values: Record<string, Json> = {};
				const missing: string[] = [];
				for (const key of request.value.keys) {
					const value = lookup(store.state, key);
					if (value === undefined) missing.push(`${key}: no value is stored under this key`);
					else values[key] = value;
				}
				if (missing.length > 0) return refuse(missing);
				return reply([JSON.stringify(values, null, 1)], { accepted: true, values });
			}
			case "command": {
				const command = request.value.command;
				if (command.kind === "run" && !parent.asyncJobManager) return refuse([noJobs]);
				const applied = store.apply(command);
				if (!applied.accepted) return refuse(applied.refusals, store.changes());
				const told = command.kind === "tell" ? await deliverMail(flow, postVia(parent)) : [];
				pruneBoards(flow);
				const lines = [...store.changes(), ...told];
				if (command.kind === "run") lines.push(driven());
				else flow.kick();
				return reply(lines, { accepted: true, mode: store.state.mode.kind });
			}
			case "execute": {
				if (!parent.asyncJobManager) return refuse([noJobs]);
				const verdict = store.submitAll(request.value.steps);
				if (!verdict.accepted) return refuse(verdict.refusals, verdict.lines);
				pruneBoards(flow);
				return reply([...verdict.lines, driven()], { accepted: true, mode: store.state.mode.kind });
			}
			default: {
				const unreachable: never = request.value;
				return unreachable;
			}
		}
	} catch (error) {
		rt.pi.logger.warn("flow: the call failed", { error: errorText(error) });
		return refuse([errorText(error)]);
	}
}

export function splitDecider(pi: ExtensionAPI, flows: ReadonlyMap<string, Flow>, ui: () => SplitUi | undefined): SplitDecider {
	return {
		decide: (request, verdict) => {
			const flow = flows.get(request.flow);
			return flow !== undefined && decide(flow, request.key, verdict).ok;
		},
		ui,
		warn: (error) => pi.logger.warn("flow: answering a split request failed", { error: errorText(error) }),
	};
}

export default function flow(pi: ExtensionAPI): void {
	const rt: Runtime = { pi, flows: new Map(), spawns: new Map(), ui: undefined };
	const decider = splitDecider(pi, rt.flows, () => rt.ui);
	pi.on("session_start", (_event, ctx) => {
		rt.ui = ctx.hasUI ? ctx.ui : undefined;
	});
	pi.on("session_switch", (_event, ctx) => {
		rt.ui = ctx.hasUI ? ctx.ui : undefined;
	});
	pi.registerMessageRenderer(SPLIT_REQUEST, (message) => renderSplitRequest(message, decider));
	pi.on("before_subagent_spawn", beforeSubagentSpawn.bind(null, rt));
	registerSplitTool(pi);
	registerFlowTopics();
	registerEvalGuard(pi);
	const tool: ToolDefinition<typeof paramsSchema> & { docTopics(): Readonly<Record<string, string>> } = {
		name: "flow",
		label: flowLabel(),
		description: DESCRIPTION,
		loadMode: "essential",
		parameters: paramsSchema,
		docTopics: flowTopics,
		execute: executeFlow.bind(null, rt),
		renderCall: (args) => renderFlowCall(args),
		renderResult: (result, options) => renderFlowResult(result, options),
	};
	pi.registerTool(omompTool(tool));
}

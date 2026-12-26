import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { AgentDefinition, AgentSession, ExtensionAPI, Settings, TaskItem } from "@oh-my-pi/pi-coding-agent";
import { type AsyncJob, agentProgress } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import {
	normalizeModelPatternList,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { hasRestorableTurn } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { cfgTaskAgentModelOverrides, cfgTaskDisabledAgents, cfgTaskIsolationApply } from "@oh-my-pi/pi-coding-agent/task/settings";
import { Shell } from "@oh-my-pi/pi-natives";
import { type Checkout, checkoutOf, recordPassingCheck } from "../_shared/checkout-checks.ts";
import { errorText } from "../_shared/errors.ts";
import { isolationAvailable, isReadOnlyRole } from "../_shared/isolation-gate.ts";
import { isOrchestratorRef } from "../_shared/orchestrator.ts";
import type { Journal, Row } from "./journal.ts";
import type { Call, Json, Known, Schema } from "./kernel.ts";
import { mismatch } from "./types.ts";

export type Prepared = { readonly model: string | string[] | undefined; readonly prepare: string | undefined };

export type FlowModelResolution =
	| { readonly kind: "ok"; readonly model: string | string[] | undefined }
	| { readonly kind: "error"; readonly message: string };

const COLON_TASK_ROLE = /^@task:(low|mid|high|free|readonly)$/i;

function colonTaskSuggestion(raw: string): string | undefined {
	const match = COLON_TASK_ROLE.exec(raw);
	if (match === null) return undefined;
	const tier = (match[1] ?? "").toLowerCase();
	const suggested = tier === "readonly" ? "@task-low" : `@task-${tier}`;
	return `\`${raw}\` is parsed as built-in role \`@task\` with thinking suffix \`:${tier}\`, not the \`task:${tier}\` tier; use \`${suggested}\` (or agent name \`task:${tier}\`) instead`;
}

function isConfiguredSelector(selector: string | string[], settings: Settings): boolean {
	const list = normalizeModelPatternList(selector);
	if (list.length === 0) return false;
	for (const entry of list) {
		if (entry.startsWith("@")) {
			if (resolveExplicitModelRole(entry, settings) === undefined) return false;
			if (resolveConfiguredModelPatterns(entry, settings).length === 0) return false;
		}
	}
	return resolveConfiguredModelPatterns(selector, settings).length > 0;
}

export function resolveFlowModel(
	callModel: string | null,
	callRole: string,
	settings: Settings,
	find: (name: string) => Pick<AgentDefinition, "model"> | undefined,
): FlowModelResolution {
	const overrides = cfgTaskAgentModelOverrides.get(settings);
	if (callModel !== null) {
		const trimmed = callModel.trim();
		if (trimmed.startsWith("@")) {
			const collision = colonTaskSuggestion(trimmed);
			if (collision !== undefined) return { kind: "error", message: collision };
			if (resolveExplicitModelRole(trimmed, settings) === undefined || resolveConfiguredModelPatterns(trimmed, settings).length === 0) {
				return { kind: "error", message: `\`${trimmed}\` is not a configured model role in \`modelRoles\`` };
			}
			return { kind: "ok", model: trimmed };
		}
		const override = overrides[trimmed];
		if (override !== undefined && isConfiguredSelector(override, settings)) return { kind: "ok", model: override };
		const agentModel = find(trimmed)?.model;
		if (agentModel !== undefined && isConfiguredSelector(agentModel, settings)) return { kind: "ok", model: agentModel };
		return {
			kind: "error",
			message: `\`${callModel}\` is neither a configured \`@<role>\` in \`modelRoles\` nor an agent with a configured model setting`,
		};
	}
	const override = overrides[callRole];
	if (override !== undefined && isConfiguredSelector(override, settings)) return { kind: "ok", model: undefined };
	const agentModel = find(callRole)?.model;
	if (agentModel !== undefined && isConfiguredSelector(agentModel, settings)) return { kind: "ok", model: undefined };
	return {
		kind: "error",
		message: `agent \`${callRole}\` has no configured model of its own; pass a model role or agent name: agent(${JSON.stringify(callRole)}, task, { model: "@task-low" })`,
	};
}

export type Host = {
	readonly pi: ExtensionAPI;
	readonly parent: AgentSession;
	readonly artifactsDir: string;
	readonly journal: Journal;
	readonly spawns: Map<string, Prepared>;
	readonly restoring: boolean;
};

type AgentCall = Extract<Call, { kind: "agent" }>;

const PLAIN: readonly Schema[] = [{ type: "string" }, { type: "number" }, { type: "boolean" }];
const UNTYPED_RESULT: Schema = { anyOf: [...PLAIN, { type: "array", items: { anyOf: PLAIN } }] };

const progressSchema = z.object({ progress: z.array(z.object({ id: z.string() }).passthrough()) }).passthrough();

const yieldsSchema = z.object({
	extractedToolData: z.object({ yield: z.array(z.object({ status: z.string().optional(), error: z.string().optional() })) }),
});

const OUTPUT_KEPT = 8000;

const failed = (error: string): Known => ({ kind: "error", error });
const clip = (text: string, kept: number): string =>
	text.length > kept ? `… ${text.length - kept} characters left out …\n${text.slice(-kept)}` : text;

export const spawnKey = (artifactsDir: string, name: string): string => `${artifactsDir}\n${name}`;

export function assignmentOf(call: AgentCall): string {
	const inputs = call.inputs.map((input, index) => {
		const declared = call.types?.inputs[index];
		const heading = `## ${declared?.name ?? `Input${call.inputs.length > 1 ? ` ${index + 1}` : ""}`}`;
		if (typeof input === "string") return `${heading}\n${input}`;
		const value = `\`\`\`json\n${JSON.stringify(input, null, 1)}\n\`\`\``;
		if (declared === undefined) return `${heading}\n${value}`;
		return `${heading}\nIts JSON Schema:\n\`\`\`json\n${JSON.stringify(declared.schema, null, 1)}\n\`\`\`\nIts value:\n${value}`;
	});
	return [
		call.task.trim(),
		...inputs,
		[
			"## How to finish",
			"Call `yield` with `data` set to what the assignment above asks you to return, in the form the schema of `yield` gives. Code reads it; nobody reads anything you write outside it.",
			"When the assignment cannot be completed, or completing it needs a decision it does not give you, call `yield` with `error` saying concretely what is missing or what went wrong. Code decides what happens then. Never return a guess as the result.",
		].join("\n"),
	].join("\n\n");
}

export async function keptTaskBranch(agentId: string, cwd: string): Promise<string | undefined> {
	const branch = `omp/task/${agentId}`;
	const child = Bun.spawn(["git", "-C", cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
		stdout: "ignore",
		stderr: "ignore",
	});
	return (await child.exited) === 0 ? branch : undefined;
}

export function handBackFailure(resultText: string): string | undefined {
	const open = resultText.lastIndexOf("<merge-summary>");
	const close = resultText.indexOf("</merge-summary>", open);
	if (open < 0 || close < 0) return undefined;
	const plain = resultText.slice(open + "<merge-summary>".length, close).replaceAll("&lt;", "<");
	return plain.includes("<system-notification>") ? plain.replace(/<\/?system-notification>/g, "").trim() : undefined;
}

function yieldedError(job: AsyncJob): string | undefined {
	const kept = yieldsSchema.safeParse(agentProgress(job.latestDetails, job.agentId ?? job.id));
	const last = kept.success ? kept.data.extractedToolData.yield.at(-1) : undefined;
	return last?.status === "aborted" ? last.error : undefined;
}

function statedReason(text: string): string {
	for (const tag of ["abort-reason", "error", "output"]) {
		const stated = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)?.[1]?.trim();
		if (stated) return stated.replaceAll("&lt;", "<");
	}
	return text.trim() || "the session ended without a result";
}

async function knownOf(job: AsyncJob, session: string, isolated: boolean, cwd: string): Promise<Known | undefined> {
	const where = `history://${session}`;
	const { structured } = job;
	if (job.status === "cancelled") return undefined;
	const reason = yieldedError(job);
	if (reason !== undefined) return failed(reason);
	const text = job.errorText ?? job.resultText ?? "";
	if (structured?.status !== "valid" || structured.data === undefined) {
		const invalid = structured?.status === "invalid" ? structured.error : undefined;
		return failed(`${clip(invalid ?? statedReason(text), 600)} (${where})`);
	}
	if (isolated) {
		const branch = await keptTaskBranch(session, cwd);
		if (branch !== undefined) {
			return failed(
				`the session finished, but OMP kept its changes on branch \`${branch}\` instead of merging them into the checkout, which may be left half-updated (${where})`,
			);
		}
		const refusal = handBackFailure(text);
		if (refusal !== undefined)
			return failed(`the session finished, but its changes did not reach the checkout: ${clip(refusal, 600)} (${where})`);
	}
	if (job.status === "failed") return failed(`${clip(statedReason(text), 600)} (${where})`);
	const value: Json = JSON.parse(JSON.stringify(structured.data));
	return { kind: "value", value };
}

async function continuedByHost(host: Host, session: string, signal: AbortSignal): Promise<AsyncJob | undefined> {
	const manager = host.parent.asyncJobManager;
	const file = path.join(host.artifactsDir, `${session}.jsonl`);
	if (!host.restoring || !manager || !existsSync(file)) return undefined;
	const peek = await SessionManager.peekSessionInit(file);
	if (!peek?.init || peek.init.isolated) return undefined;
	const goesOn = hasRestorableTurn((await loadEntriesFromFile(file)).filter((entry) => entry.type !== "session"));
	if (manager.getJob(session) === undefined && !goesOn) return undefined;
	const { promise, resolve } = Promise.withResolvers<AsyncJob | undefined>();
	const check = (): void => {
		const job = manager.getJob(session);
		if (job) resolve(job);
	};
	const unsubscribe = manager.onJobsChanged(check);
	const abort = (): void => resolve(undefined);
	signal.addEventListener("abort", abort, { once: true });
	check();
	try {
		return await promise;
	} finally {
		signal.removeEventListener("abort", abort);
		unsubscribe();
	}
}

async function runAgent(
	host: Host,
	row: Row,
	call: AgentCall,
	cutSession: string | undefined,
	signal: AbortSignal,
): Promise<Known | undefined> {
	const { parent, pi, journal } = host;
	const cwd = parent.sessionManager.getCwd();
	const manager = parent.asyncJobManager;
	const task = parent.getToolByName("task");
	if (!task || !manager) return failed("the `task` tool or background jobs are unavailable in this session");

	const settle = async (job: AsyncJob, session: string, isolated: boolean): Promise<Known | undefined> => {
		manager.acknowledgeDeliveries([job.id]);
		journal.add({ kind: "spawned", n: row.n, session });
		const cancel = (): void => {
			manager.cancel(job.id);
		};
		if (signal.aborted) cancel();
		else signal.addEventListener("abort", cancel, { once: true });
		await job.promise;
		signal.removeEventListener("abort", cancel);
		return knownOf(job, session, isolated, cwd);
	};

	const continued = cutSession === undefined ? undefined : await continuedByHost(host, cutSession, signal);
	if (continued !== undefined && cutSession !== undefined) return settle(continued, cutSession, false);
	if (signal.aborted) return undefined;

	const wrong = call.types?.inputs.flatMap(({ name, schema }, index) => {
		const input = call.inputs[index];
		const problem = input === undefined ? undefined : mismatch(schema, input);
		return problem === undefined ? [] : [`input \`${name}\` of agent \`${call.role}\` does not have its declared type: ${problem}`];
	});
	if (wrong !== undefined && wrong.length > 0) return failed(wrong.join("\n"));

	const { agents } = await discoverAgents(cwd, os.homedir(), parent.effectiveExtensionRoots);
	const definitions = [...agents, ...parent.getSessionAgents()];
	const disabled = cfgTaskDisabledAgents.get(parent.settings);
	const find = (name: string) => (disabled.includes(name) ? undefined : getAgent(definitions, name));
	const definition = find(call.role);
	if (definition === undefined) return failed(`there is no agent named \`${call.role}\``);
	const resolvedModel = resolveFlowModel(call.model, call.role, parent.settings, find);
	if (resolvedModel.kind === "error") return failed(resolvedModel.message);
	const isolated = (await isolationAvailable(pi, cwd)) && !(await isReadOnlyRole(definition));
	if (isolated && !cfgTaskIsolationApply.get(parent.settings)) {
		return failed("`task.isolation.apply` is off, so what this agent changes would never reach the checkout the flow goes on with");
	}

	const name = `Flow${row.n}_${call.role.replace(/^.*:/, "").replace(/[^A-Za-z0-9]+/g, "_")}_${randomUUID().slice(0, 4)}`;
	const item: TaskItem = {
		name,
		agent: call.role,
		task: assignmentOf(call),
		solutionSpace: "as the assignment states",
		outputSchema: call.types?.result ?? UNTYPED_RESULT,
		schemaMode: "strict",
		...(isolated ? { isolated: true } : {}),
	};
	const key = spawnKey(host.artifactsDir, name);
	host.spawns.set(key, { model: resolvedModel.model, prepare: call.prepare ?? undefined });
	try {
		const said = await task
			.execute(`flow-${randomUUID()}`, { context: "One call of a flow. The assignment is complete in itself.", tasks: [item] })
			.catch((error: unknown) => errorText(error));
		if (typeof said === "string") return failed(clip(said, 600));
		const progress = progressSchema.safeParse(said.details);
		const id = progress.success ? progress.data.progress[0]?.id : undefined;
		const job = id === undefined ? undefined : manager.getJob(id);
		if (job === undefined) {
			const text = said.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
			return failed(clip(text || "the `task` tool started no background job", 600));
		}
		return await settle(job, job.agentId ?? job.id, isolated);
	} finally {
		host.spawns.delete(key);
	}
}

async function orchestratorCheckout(host: Host, cwd: string): Promise<Checkout | undefined> {
	const id = host.parent.getAgentId();
	const ref = id === undefined ? undefined : AgentRegistry.global().get(id);
	if (ref === undefined || !isOrchestratorRef(ref)) return undefined;
	try {
		return await checkoutOf(cwd);
	} catch (error) {
		host.pi.logger.warn("flow: reading the checkout a command checks failed", { error: errorText(error) });
		return undefined;
	}
}

async function runCommand(host: Host, command: string, signal: AbortSignal): Promise<Known | undefined> {
	const cwd = host.parent.sessionManager.getCwd();
	const checkout = await orchestratorCheckout(host, cwd);
	let output = "";
	const result = await new Shell().run({ command, cwd, signal }, (error, chunk) => {
		if (error === null) output += chunk;
	});
	if (result.cancelled || signal.aborted) return undefined;
	if (result.exitCode !== 0) {
		return failed(`\`${command}\` exited with ${result.exitCode ?? "no status"}:\n${clip(output.trim(), OUTPUT_KEPT)}`);
	}
	const sessionFile = host.parent.sessionManager.getSessionFile();
	if (checkout !== undefined && sessionFile) {
		await recordPassingCheck(sessionFile, { command, checkout }).catch((error: unknown) =>
			host.pi.logger.warn("flow: recording a passing command failed", { error: errorText(error) }),
		);
	}
	return { kind: "value", value: output.trimEnd() };
}

export async function dispatchCall(host: Host, row: Row, cutSession: string | undefined, signal: AbortSignal): Promise<Known | undefined> {
	return row.call.kind === "sh" ? runCommand(host, row.call.command, signal) : runAgent(host, row, row.call, cutSession, signal);
}

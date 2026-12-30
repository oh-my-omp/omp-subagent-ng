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
	ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON, type AsyncJob } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import { gated } from "../_shared/activation.ts";
import { type AgentRow, type AgentStatus, rowsOf, taskSnapshotSchema } from "../_shared/agent-nodes.ts";
import { type CostedCall, type Grader, sampleOf } from "../_shared/call-cost.ts";
import { createGrader } from "../_shared/call-grader.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { extensionLogger } from "../_shared/dispatch-gates.ts";
import { errorText } from "../_shared/errors.ts";
import { routeSpawn } from "../_shared/model-admission.ts";
import { ORCHESTRATOR_AGENT } from "../_shared/orchestrator.ts";
import { type SessionCosts, sessionCosts } from "../_shared/session-costs.ts";
import { sessionArtifactsDir } from "../_shared/session-files.ts";
import { runPrepare, writePrepare } from "../_shared/workspace.ts";
import { assignmentOf, dispatchCall, type Prepared, resolveFlowModel, spawnKey } from "./dispatch.ts";
import { DESCRIPTION, flowTopics, registerFlowTopics } from "./docs.ts";
import { type AgentCall, drive } from "./drive.ts";
import { registerEvalGuard, scriptPath } from "./eval-guard.ts";
import { Journal, jsonSchema, latestRun, newRun, type Row } from "./journal.ts";
import { jsKernelOf, type KernelPorts } from "./js-kernel.ts";
import type { Json } from "./kernel.ts";
import { type FlowDetails, flowLabel, renderFlowCall, renderFlowResult } from "./render.ts";
import { callLabel, report } from "./report.ts";
import { compileFlow, goalProblem } from "./types.ts";

const paramsSchema = z.object({
	op: z
		.enum(["start", "continue", "stop", "status"])
		.describe(
			"What to do. `start`: run a flow file as this session's flow. `continue`: go on with a flow that is stopped or threw, keeping the results of its finished calls; with `path` or `code` it goes on with that edited file. `stop`: stop the running flow and cancel its subagents. `status`: report every call and its result.",
		),
	path: z
		.string()
		.optional()
		.describe(
			"The TypeScript file that defines `function flow(goal)`. `start` needs `path` or `code`; `continue` takes either, when the file changed.",
		),
	code: z.string().optional().describe("The text of the flow file, instead of `path`."),
	goal: z
		.union([z.string(), z.array(z.unknown()), z.record(z.string(), z.unknown())])
		.optional()
		.describe(
			"With `start`, optional: what this flow is to do, as a text, a list or an object; `flow` is called with it. An object, also in a list, needs its type in the flow file: `function flow(goal: Goal)`.",
		),
});
type Params = z.infer<typeof paramsSchema>;

type Active = { readonly job: string; readonly stop: (reason: string) => void; readonly finished: Promise<void> };
type Run = { readonly journal: Journal; active: Active | undefined };
type KernelOf = (parent: AgentSession) => KernelPorts | undefined;
type Runtime = {
	readonly pi: ExtensionAPI;
	readonly kernelOf: KernelOf;
	readonly grader: (ctx: ExtensionContext) => Grader;
	readonly runs: Map<string, Run>;
	readonly spawns: Map<string, Prepared>;
};

const FLOW_MESSAGE = "omp-subagent-ng/flow";

const STARTED =
	"The flow runs in the background; its result is delivered to you when it finishes or throws. With nothing else to do, end your turn: the `wait` tool returns for every single subagent of the flow, not for the flow.";

async function artifactsDirOf(parent: AgentSession): Promise<string> {
	await parent.sessionManager.ensureOnDisk();
	await parent.sessionManager.flush();
	const file = parent.sessionManager.getSessionFile();
	if (!file) throw new Error("a flow needs a persisted session");
	return sessionArtifactsDir(file);
}

function currentRun(rt: Runtime, artifactsDir: string): Run | undefined {
	const known = rt.runs.get(artifactsDir);
	if (known) return known;
	const dir = latestRun(artifactsDir);
	if (dir === undefined) return undefined;
	const run: Run = { journal: Journal.open(dir), active: undefined };
	rt.runs.set(artifactsDir, run);
	return run;
}

function settleCut(run: Run): void {
	if (run.active === undefined && run.journal.state.phase.kind === "running") {
		run.journal.add({ kind: "stopped", reason: "OMP ended while the flow was running; continue it only when the user asks for it" });
	}
}

async function costedCall(costs: SessionCosts, parent: AgentSession, call: AgentCall): Promise<CostedCall> {
	const agents = await costs.agents();
	const resolved = resolveFlowModel(call.model, call.role, parent.settings, (name) => agents.get(name));
	const model = resolved.kind === "ok" ? resolved.model : undefined;
	return {
		label: `agent(${JSON.stringify(call.role)})`,
		effort: await costs.subagentEffort({ agent: call.role, model, effort: undefined, inherits: parent }),
		inputChars: assignmentOf(call).length,
		sample: sampleOf(`${call.task}\n${JSON.stringify(call.inputs)}`),
	};
}

function launch(rt: Runtime, ctx: ExtensionContext, parent: AgentSession, artifactsDir: string, run: Run, restoring: boolean): void {
	const manager = parent.asyncJobManager;
	if (!manager) throw new Error("a flow runs as a background job, and this session has no background jobs");
	const kernel = rt.kernelOf(parent);
	if (!kernel) throw new Error("a flow runs its code in the JavaScript kernel of the `eval` tool, and this session has no `eval` tool");
	const { journal } = run;
	const host = { pi: rt.pi, parent, artifactsDir, journal, spawns: rt.spawns, restoring };
	const costs = sessionCosts(parent, ctx, "flow", rt.grader);
	const finished = Promise.withResolvers<void>();
	const stop = new AbortController();
	let reason = "the flow's job was cancelled";

	const revived = (): void => {
		for (const row of journal.state.rows.values()) {
			if (row.session !== undefined && row.known !== undefined) manager.acknowledgeDeliveries([row.session]);
		}
	};
	const unsubscribe = restoring ? manager.onJobsChanged(revived) : undefined;

	const job = manager.register(
		"task",
		"flow",
		async ({ signal }) => {
			try {
				await drive(
					journal,
					{
						...kernel,
						admit: async (calls) => costs.admit(await Promise.all(calls.map((call) => costedCall(costs, parent, call)))),
						dispatch: (row, cutSession, childSignal) => dispatchCall(host, row, cutSession, childSignal),
					},
					AbortSignal.any([signal, stop.signal]),
				);
			} catch (error) {
				rt.pi.logger.warn("flow: running the flow failed", { error: errorText(error) });
				journal.add({ kind: "threw", error: `running the flow failed: ${errorText(error)}`, keys: [] });
			} finally {
				unsubscribe?.();
				if (journal.state.phase.kind === "running" && signal.reason !== ASYNC_JOB_MANAGER_SHUTDOWN_REASON) {
					journal.add({ kind: "stopped", reason });
				}
				run.active = undefined;
				finished.resolve();
			}
			return report(journal);
		},
		{ id: "flow", ownerId: parent.getAgentId() },
	);
	run.active = {
		job,
		stop: (why) => {
			reason = why;
			manager.acknowledgeDeliveries([job]);
			stop.abort();
		},
		finished: finished.promise,
	};
}

async function sourceOf(params: Params, ctx: ExtensionContext): Promise<string | undefined> {
	if (params.path !== undefined && params.code !== undefined) throw new Error("pass `path` or `code`, not both");
	if (params.path === undefined) return params.code;
	const file = await scriptPath({ kind: "cell", file: params.path }, ctx);
	if (file === null) throw new Error(`\`${params.path}\` is not a local file`);
	return Bun.file(file).text();
}

function checkFlow(source: string, goal: Json): void {
	const compiled = compileFlow(source);
	if (!compiled.ok) throw new Error(compiled.problems.join("\n"));
	const problem = goalProblem(compiled.goal, goal);
	if (problem !== undefined) throw new Error(problem);
}

function rowStatus(row: Row, running: boolean): AgentStatus {
	if (row.known === undefined) return running ? "running" : "aborted";
	return row.known.kind === "value" ? "done" : "failed";
}

function agentRow(row: Row, session: string, running: boolean, job: AsyncJob | undefined): AgentRow {
	const snapshot = job === undefined ? undefined : taskSnapshotSchema.safeParse(job.latestDetails);
	const rows = snapshot?.success ? rowsOf(snapshot.data) : [];
	const seen = rows.find((candidate) => candidate.id === session) ?? (rows.length === 1 ? rows[0] : undefined);
	return { ...seen, id: session, task: `#${row.n} ${callLabel(row)}`, assignment: undefined, status: rowStatus(row, running) };
}

export function flowAgents(journal: Journal, jobOf: (session: string) => AsyncJob | undefined): AgentRow[] {
	const running = journal.state.phase.kind === "running";
	return [...journal.state.rows.values()].flatMap((row) =>
		row.session === undefined ? [] : [agentRow(row, row.session, running, jobOf(row.session))],
	);
}

async function perform(rt: Runtime, params: Params, ctx: ExtensionContext): Promise<AgentToolResult<unknown>> {
	const parent = callerSession(ctx);
	if (!parent) throw new Error("could not resolve the calling session in the agent registry");
	if (params.op !== "start" && params.goal !== undefined)
		throw new Error("`goal` belongs to `start`; a flow keeps the goal it started with");
	if ((params.op === "stop" || params.op === "status") && (params.path ?? params.code) !== undefined) {
		throw new Error(`\`${params.op}\` takes neither \`path\` nor \`code\``);
	}
	const artifactsDir = await artifactsDirOf(parent);
	const run = currentRun(rt, artifactsDir);
	if (run) settleCut(run);
	const manager = parent.asyncJobManager;
	const jobOf = (session: string): AsyncJob | undefined =>
		manager?.getJob(session) ?? manager?.getAllJobs().find((job) => job.agentId === session);
	const reply = (text: string, shown: Run | undefined): AgentToolResult<unknown> => ({
		content: [{ type: "text", text }],
		details: {
			accepted: true,
			mode: shown?.journal.state.phase.kind ?? "idle",
			agents: shown === undefined ? [] : flowAgents(shown.journal, jobOf),
		} satisfies FlowDetails,
	});

	switch (params.op) {
		case "start": {
			if (run?.active) throw new Error("this session's flow is still running; `stop` it first");
			const source = await sourceOf(params, ctx);
			if (source === undefined) throw new Error("`start` needs the flow file, as `path` or `code`");
			const goal = jsonSchema.parse(params.goal ?? null);
			checkFlow(source, goal);
			const started: Run = { journal: Journal.begin(newRun(artifactsDir), source, goal), active: undefined };
			rt.runs.set(artifactsDir, started);
			launch(rt, ctx, parent, artifactsDir, started, false);
			return reply(`${STARTED}\nfiles: ${started.journal.dir}`, started);
		}
		case "continue": {
			if (!run) throw new Error("this session has no flow to continue; `start` one");
			if (run.active) throw new Error("this session's flow is running already");
			const source = await sourceOf(params, ctx);
			if (run.journal.state.phase.kind === "done" && source === undefined) {
				throw new Error("this session's flow has finished; `continue` it with an extended file, or `start` a new one");
			}
			if (source !== undefined) {
				checkFlow(source, run.journal.state.goal);
				run.journal.replaceSource(source);
			}
			run.journal.add({ kind: "continued" });
			launch(rt, ctx, parent, artifactsDir, run, false);
			return reply(STARTED, run);
		}
		case "stop": {
			if (!run?.active) throw new Error("no flow is running in this session");
			const { active } = run;
			active.stop("stopped on request");
			await active.finished;
			return reply(report(run.journal), run);
		}
		case "status":
			return reply(run === undefined ? "this session has no flow yet" : report(run.journal), run);
		default: {
			const unreachable: never = params.op;
			return unreachable;
		}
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
	try {
		return await perform(rt, paramsSchema.parse(rawParams), ctx);
	} catch (error) {
		const refusal = errorText(error);
		return {
			content: [{ type: "text", text: `refused: ${refusal}` }],
			details: { accepted: false, refusals: [refusal] } satisfies FlowDetails,
			isError: true,
		};
	}
}

const runsFlow = (parent: AgentSession, ownerId: string): boolean =>
	parent.asyncJobManager
		?.getAllJobs()
		.some((job) => job.type === "task" && job.label === "flow" && job.ownerId === ownerId && job.status === "running") === true;

async function reopened(rt: Runtime, ctx: ExtensionContext): Promise<void> {
	const file = ctx.sessionManager.getSessionFile();
	if (ctx.agent.name !== ORCHESTRATOR_AGENT || !file) return;
	const artifactsDir = sessionArtifactsDir(file);
	const run = currentRun(rt, artifactsDir);
	if (run?.journal.state.phase.kind !== "running" || run.active) return;
	const parent = callerSession(ctx);
	if (!parent) throw new Error("could not resolve the session whose flow was cut off");
	if (runsFlow(parent, ctx.agent.id)) return;
	if (process.argv.includes("--restore")) {
		launch(rt, ctx, parent, artifactsDir, run, true);
		return;
	}
	settleCut(run);
	rt.pi.sendMessage({ customType: FLOW_MESSAGE, content: report(run.journal), display: true }, { triggerTurn: false });
}

async function beforeSubagentSpawn(
	rt: Runtime,
	event: BeforeSubagentSpawnEvent,
	ctx: ExtensionContext,
): Promise<BeforeSubagentSpawnEventResult | undefined> {
	const parentFile = ctx.sessionManager.getSessionFile();
	if (event.invocationKind !== "task" || !event.spawnKey || !parentFile) return;
	const dir = sessionArtifactsDir(parentFile);
	const key = spawnKey(dir, event.spawnKey.slice(event.spawnKey.lastIndexOf(".") + 1));
	const prepared = rt.spawns.get(key);
	if (!prepared) return;
	rt.spawns.delete(key);
	if (prepared.prepare !== undefined) {
		try {
			await writePrepare(path.join(dir, `${event.spawnKey}.jsonl`), prepared.prepare);
		} catch (error) {
			return { block: true, reason: `flow: handing the new session its \`prepare\` command failed: ${errorText(error)}` };
		}
	}
	if (prepared.model === undefined) return undefined;
	const parent = callerSession(ctx);
	if (!parent) return { block: true, reason: "flow: could not resolve the session that starts this agent" };
	return routeSpawn(parent, event, prepared.model);
}

async function prepareWorkspace(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const session = callerSession(ctx);
	const file = ctx.sessionManager.getSessionFile();
	if (ctx.agent.kind !== "sub" || !session || !file) return;
	const problem = await runPrepare(file, ctx.sessionManager.getCwd()).then(
		(prepared) => (prepared.kind === "failed" ? prepared.message : undefined),
		(error: unknown) => errorText(error),
	);
	if (problem === undefined) return;
	pi.logger.warn(`flow: ${problem}`);
	session.agent.addBeforeModelCallHook(() => {
		throw new Error(problem);
	});
}

export function registerFlow(pi: ExtensionAPI, kernelOf: KernelOf): void {
	const rt: Runtime = { pi, kernelOf, grader: createGrader(extensionLogger(pi)), runs: new Map(), spawns: new Map() };
	pi.on("session_start", async (_event, ctx) => {
		try {
			await reopened(rt, ctx);
		} catch (error) {
			pi.logger.warn("flow: reopening the session's flow failed", { error: errorText(error) });
		}
	});
	pi.on("before_subagent_spawn", beforeSubagentSpawn.bind(null, rt));
	pi.on("before_agent_start", async (_event, ctx) => {
		await prepareWorkspace(pi, ctx);
	});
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

export default gated((pi, scope) => {
	if (scope === "swarm") registerFlow(pi, jsKernelOf);
	else registerEvalGuard(pi);
});

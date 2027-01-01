import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { formatModelStringWithRouting, resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	assertPerCallModelApproved,
	PerCallModelError,
	PerCallModelUnavailableError,
	parentModelGrantPattern,
} from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { cfgTaskPerCallModel, cfgTaskPerCallModelAllow, perCallModelEnabled } from "@oh-my-pi/pi-coding-agent/task/settings";
import { invalidModelSelectorReason } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { language } from "../../omomp-shared/i18n.ts";
import { callerSession } from "./caller-session.ts";
import { attachInternalRoot, reachesInternalRoot } from "./internal-root.ts";
import { admitsModel, type EffortLimit, entryLimit } from "./model-admission.ts";
import { ORCHESTRATOR_AGENT } from "./orchestrator.ts";
import { processWeakMap } from "./process-state.ts";
import { type SessionScope, sessionScope } from "./session-scope.ts";

type Bilingual = { readonly en: string; readonly zh: string };

type Problem = Bilingual & { readonly mayPass: boolean };

type JudgedEntry =
	| { readonly kind: "usable"; readonly model: Model<Api>; readonly limit: EffortLimit }
	| { readonly kind: "unavailable"; readonly problem: Problem }
	| { readonly kind: "invalid"; readonly problem: Problem };

type Examined = { readonly kind: "open" } | { readonly kind: "closed"; readonly problem: Bilingual };

type Activation = Examined | { readonly kind: "follows-closed-main" };

const REFRESH_WAIT_MS = 10_000;

const lasting = (en: string, zh: string): Problem => ({ en, zh, mayPass: false });
const passing = (en: string, zh: string): Problem => ({ en, zh, mayPass: true });

function gateProblem(settings: AgentSession["settings"]): Problem | undefined {
	if (perCallModelEnabled(settings, "task")) return undefined;
	const machine = cfgTaskPerCallModel.get(settings.grantAuthority());
	const effective = cfgTaskPerCallModel.get(settings);
	return machine === "on"
		? lasting(
				`\`task.perCallModel\` is \`on\` on this machine, but this project's settings turn it to \`${effective}\`; remove it from the project settings`,
				`本机的 \`task.perCallModel\` 是 \`on\`，但当前项目的设置把它改成了 \`${effective}\`；请从项目设置中删掉这一项`,
			)
		: lasting(`\`task.perCallModel\` is \`${machine}\`; set it to \`on\``, `\`task.perCallModel\` 是 \`${machine}\`；请设为 \`on\``);
}

function judgeEntry(
	session: AgentSession,
	entry: string,
	grants: AgentSession["settings"],
	parentModelPattern: string | undefined,
): JudgedEntry {
	const { settings, modelRegistry } = session;
	const at = (reason: Problem): Problem => ({
		en: `\`task.perCallModelAllow\` entry \`${entry}\` ${reason.en}`,
		zh: `\`task.perCallModelAllow\` 的条目 \`${entry}\` ${reason.zh}`,
		mayPass: reason.mayPass,
	});
	const inexact: JudgedEntry = {
		kind: "invalid",
		problem: at(
			lasting(
				"is not one exact `provider/model-id` or `provider/model-id:effort`; role names, patterns and lists are not accepted",
				"不是一个确切的 `provider/model-id` 或 `provider/model-id:档位`；不接受角色名、通配符或列表",
			),
		),
	};
	if (entry === "") return inexact;
	if (perCallModelEnabled(settings, "task") && invalidModelSelectorReason(entry, entry, { settings, invocationKind: "task" }))
		return inexact;
	const catalog = modelRegistry.getAll();
	const { model } = resolveModelOverride([entry], { getAvailable: () => catalog }, undefined, { exactOnly: true });
	if (model === undefined) {
		return {
			kind: "invalid",
			problem: at(
				passing("names no chat model omp knows; check the provider and model id", "在 omp 的模型目录里找不到；请核对 provider 和模型 id"),
			),
		};
	}
	const identity = formatModelStringWithRouting(model);
	const limit = entryLimit(entry, identity);
	if (limit === undefined) {
		return {
			kind: "invalid",
			problem: at(
				lasting(
					`is not the model's own name; write it as \`${identity}\`, or as \`${identity}:low\` (or another effort) to allow only that effort`,
					`不是模型本身的名字；请写成 \`${identity}\`，只允许某个档位时写成 \`${identity}:low\`（或其他档位）`,
				),
			),
		};
	}
	try {
		assertPerCallModelApproved(model, { settings: grants, agentName: ORCHESTRATOR_AGENT, parentModelPattern }, modelRegistry);
		return { kind: "usable", model, limit };
	} catch (error) {
		if (error instanceof PerCallModelUnavailableError) {
			return {
				kind: "unavailable",
				problem: at(
					passing(
						"is not available now: its provider is signed out or disabled, and no other entry is available; sign in, or list an available model",
						"当前不可用：provider 未登录或已停用，名单里也没有其他可用的条目；请登录，或写上可用的模型",
					),
				),
			};
		}
		if (error instanceof PerCallModelError) {
			return {
				kind: "invalid",
				problem: at(
					lasting(
						"is granted by nothing: omp accepts only a model named in this machine's `modelRoles` or the main session's own model; name it in a role, or remove the entry",
						"没有得到授权：omp 只接受本机 `modelRoles` 写明的模型或主会话当前的模型；请把它写进某个角色，或删掉这个条目",
					),
				),
			};
		}
		throw error;
	}
}

function allowlistProblems(session: AgentSession): readonly Problem[] {
	const { settings } = session;
	const gate = gateProblem(settings);
	const authority = settings.grantAuthority();
	const entries = [...new Set(cfgTaskPerCallModelAllow.get(authority).map((entry) => entry.trim()))];
	if (entries.length === 0) {
		const empty = lasting(
			"`task.perCallModelAllow` is empty; list the exact `provider/model-id` of every model subagents may use",
			"`task.perCallModelAllow` 为空；请列出子代理可以使用的每个模型的确切 `provider/model-id`",
		);
		return gate === undefined ? [empty] : [gate, empty];
	}
	const parentModelPattern = session.model && parentModelGrantPattern(session.model);
	const grants = authority.overlay({ "task.perCallModelAllow": [] });
	const judged = entries.map((entry) => judgeEntry(session, entry, grants, parentModelPattern));
	const usable = judged.flatMap((entry) => (entry.kind === "usable" ? [entry] : []));
	const problems = judged.flatMap((entry) =>
		entry.kind === "invalid" || (entry.kind === "unavailable" && usable.length === 0) ? [entry.problem] : [],
	);
	if (
		gate === undefined &&
		usable.length > 0 &&
		!usable.some(({ model, limit }) => admitsModel(session, model, limit === "any" ? "undecided" : limit))
	) {
		problems.push(
			lasting(
				"this project's `task.perCallModelAllow` shares no entry with this machine's list, so no model is left; remove it from the project settings or list a shared model",
				"当前项目的 `task.perCallModelAllow` 与本机名单没有相同的条目，没有可用的模型；请从项目设置中删掉它，或写上本机名单里的模型",
			),
		);
	}
	return gate === undefined ? problems : [gate, ...problems];
}

function closed(problems: readonly Bilingual[]): Examined {
	const config = path.join(getAgentDir(), "config.yml");
	const listed = (key: keyof Bilingual): string => problems.map((problem) => `- ${problem[key]}`).join("\n");
	return {
		kind: "closed",
		problem: {
			en: `omp-subagent-ng is not active: it needs a valid subagent model allowlist in omp's configuration (${config}).\n${listed("en")}\nFix this and restart omp; until then the plugin adds nothing to this session.`,
			zh: `omp-subagent-ng 未启用：它需要在 omp 配置（${config}）里有一份有效的子代理模型白名单。\n${listed("zh")}\n改好后重启 omp；在此之前插件不会对会话做任何改动。`,
		},
	};
}

async function examine(session: AgentSession): Promise<Examined> {
	const { modelRegistry } = session;
	let problems = allowlistProblems(session);
	if (problems.some((problem) => problem.mayPass) && modelRegistry.isBackgroundRefreshPending()) {
		await Promise.race([modelRegistry.awaitBackgroundRefresh(), Bun.sleep(REFRESH_WAIT_MS)]);
		problems = allowlistProblems(session);
	}
	return problems.length === 0 ? { kind: "open" } : closed(problems);
}

type Verdict = { readonly activation: Promise<Activation>; reported: boolean };

const verdicts = processWeakMap<Verdict>("activation.verdicts");

const follow = (session: AgentSession | undefined): Activation =>
	session !== undefined && reachesInternalRoot(session) ? { kind: "open" } : { kind: "follows-closed-main" };

async function decide(ctx: ExtensionContext): Promise<Activation> {
	const session = callerSession(ctx);
	if (ctx.agent.kind !== "main") return follow(session);
	if (session === undefined) {
		return closed([
			{
				en: `the session of agent \`${ctx.agent.id}\` is not registered, so its settings cannot be read`,
				zh: `agent \`${ctx.agent.id}\` 的会话没有登记，读不到它的设置`,
			},
		]);
	}
	const examined = await examine(session);
	if (examined.kind === "open") await attachInternalRoot(session);
	return examined;
}

function verdictFor(event: object, ctx: ExtensionContext): Verdict {
	const known = verdicts.get(event);
	if (known !== undefined) return known;
	const created: Verdict = { activation: decide(ctx), reported: false };
	verdicts.set(event, created);
	return created;
}

function report(pi: ExtensionAPI, ctx: ExtensionContext, problem: Bilingual): void {
	pi.logger.error(problem.en);
	const shown = problem[language()];
	if (!ctx.hasUI) throw new Error(shown);
	ctx.ui.notify(shown, "error");
}

export type ScopedInstall = (pi: ExtensionAPI, scope: SessionScope) => void;

export function gated(install: ScopedInstall): (pi: ExtensionAPI) => void {
	return (pi) => {
		let installed = false;
		pi.on("session_start", async (event, ctx) => {
			if (installed) return;
			const verdict = verdictFor(event, ctx);
			const activation = await verdict.activation;
			switch (activation.kind) {
				case "open":
					installed = true;
					install(pi, sessionScope(ctx));
					return;
				case "follows-closed-main":
					return;
				case "closed": {
					if (verdict.reported) return;
					verdict.reported = true;
					report(pi, ctx, activation.problem);
					return;
				}
				default: {
					const unreachable: never = activation;
					return unreachable;
				}
			}
		});
	};
}

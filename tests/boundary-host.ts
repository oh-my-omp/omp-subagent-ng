import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import {
	type AgentSession,
	type CreateAgentSessionOptions,
	createAgentSession,
	type Extension,
	type ExtensionError,
	type ExtensionFactory,
	type ExtensionUIContext,
	SessionManager,
	Settings,
} from "@oh-my-pi/pi-coding-agent";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import manifest from "../package.json";
import { hostSessions } from "./extension-harness.ts";
import { type Reply, startProvider, type WireRequest } from "./fork-task-host.ts";

export const LISTED = "pool/listed";
export const SPARE = "pool/spare";
export const UNLISTED = "pool/unlisted";
export const UNGRANTED = "pool/ungranted";
export const SIGNED_OUT = "dark/signed-out";
export const THINKER = "pool/thinker";

export type Config = Readonly<Record<string, unknown>>;

export const configured = (allow: readonly string[], task: Config = {}): Config => ({
	modelRoles: { default: UNLISTED, "task-low": LISTED, "task-mid": SPARE, "task-free": SIGNED_OUT, "task-high": `${THINKER}:low` },
	retry: { enabled: false },
	task: { perCallModel: "on", perCallModelAllow: allow, maxRecursionDepth: 3, ...task },
});

export const OPEN: Config = configured([LISTED]);

type Arrange = (entries: readonly string[]) => readonly string[];

const entryOf = (name: string): string => `./extensions/${name}/index.ts`;

export const without =
	(name: string): Arrange =>
	(entries) =>
		entries.filter((entry) => entry !== entryOf(name));

export const first =
	(name: string): Arrange =>
	(entries) => [entryOf(name), ...without(name)(entries)];

async function pluginFactories(arrange: Arrange): Promise<readonly ExtensionFactory[]> {
	return Promise.all(
		arrange(manifest.omp.extensions).map(async (entry): Promise<ExtensionFactory> => {
			const module: { readonly default: ExtensionFactory } = await import(join("..", entry));
			return module.default;
		}),
	);
}

export type Role = {
	readonly id: string;
	readonly name: string;
	readonly parentId: string;
	readonly depth: number;
	readonly model?: string;
	readonly effort?: CreateAgentSessionOptions["thinkingLevel"];
};

export type Notice = { readonly text: string; readonly level: string | undefined };

export type Booted = {
	readonly session: AgentSession;
	readonly runner: ExtensionRunner;
	readonly plugin: readonly Extension[];
	readonly errors: readonly ExtensionError[];
	readonly notices: readonly Notice[];
	readonly toolsBefore: readonly string[];
};

export type MainOptions = {
	readonly ui?: boolean;
	readonly roots?: () => EffectiveExtensionRoots;
	readonly before?: readonly ExtensionFactory[];
};

export type WorldOptions = {
	readonly project?: Config;
	readonly arrange?: Arrange;
	readonly reply?: (request: WireRequest) => Reply;
};

export type World = {
	readonly cwd: string;
	readonly requests: readonly WireRequest[];
	readonly signedOut: Set<string>;
	main(options?: MainOptions): Promise<Booted>;
	reload(main: Booted): Promise<Booted>;
	child(parent: Booted, role: Role): Promise<Booted>;
	close(): Promise<void>;
};

const model = (id: string) => ({
	id,
	name: id,
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 4096,
});

const thinker = {
	...model("thinker"),
	reasoning: true,
	thinking: { mode: "effort" as const, efforts: THINKING_EFFORTS.filter((effort) => ["low", "medium", "high"].includes(effort)) },
};

function recordingUi(notices: Notice[]): ExtensionUIContext {
	return new Proxy({} as ExtensionUIContext, {
		get: (_target, member) => {
			if (member === "notify") return (text: string, level?: string) => notices.push({ text, level });
			return member === "then" ? undefined : () => undefined;
		},
	});
}

export async function openWorld(
	config: Config,
	{ project, arrange = (entries) => entries, reply = () => ({ kind: "text", text: "ok" }) }: WorldOptions = {},
): Promise<World> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "osm-boundary-")));
	const cwd = join(root, "work");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".omp"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "config.yml"), JSON.stringify(config));
	if (project !== undefined) writeFileSync(join(cwd, ".omp", "config.yml"), JSON.stringify(project));
	const settings = await Settings.loadReadOnly({ cwd, agentDir });
	const provider = startProvider(reply);
	const host = hostSessions();
	const { modelRegistry } = host;
	const endpoint = { baseUrl: provider.baseUrl, apiKey: "key", api: "openai-completions" as const };
	modelRegistry.registerProvider("pool", { ...endpoint, models: [...["listed", "spare", "unlisted", "ungranted"].map(model), thinker] });
	modelRegistry.registerProvider("dark", { ...endpoint, models: [model("signed-out")] });
	const available = modelRegistry.getAvailable.bind(modelRegistry);
	const signedOut = new Set(["dark"]);
	modelRegistry.getAvailable = (...args) => available(...args).filter((candidate) => !signedOut.has(candidate.provider));
	const factories = await pluginFactories(arrange);
	const sessions: AgentSession[] = [];
	const pluginOf = (runner: ExtensionRunner, skipped: number): readonly Extension[] =>
		runner
			.getLoadedExtensions()
			.filter(({ path }) => path.startsWith("<inline-"))
			.slice(skipped, skipped + factories.length);

	const boot = async (options: CreateAgentSessionOptions, before: readonly ExtensionFactory[], ui: boolean): Promise<Booted> => {
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			model: modelRegistry.find("pool", "unlisted"),
			modelRegistry,
			sessionManager: SessionManager.create(cwd, join(root, "sessions")),
			extensions: [...before, ...factories],
			disableExtensionDiscovery: true,
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			...options,
		});
		sessions.push(session);
		const runner = session.extensionRunner;
		if (runner === undefined) throw new Error("the session has no extension runner");
		const errors: ExtensionError[] = [];
		const notices: Notice[] = [];
		const toolsBefore = session.getEnabledToolNames();
		await initializeExtensions(session, {
			reportSendError: (_action, error) => errors.push({ extensionPath: "send", event: "send", error: error.message }),
			reportRuntimeError: (error) => errors.push(error),
			...(ui ? { uiContext: recordingUi(notices), mode: "tui" as const } : {}),
		});
		return { session, runner, plugin: pluginOf(runner, before.length), errors, notices, toolsBefore };
	};

	return {
		cwd,
		requests: provider.requests,
		signedOut,
		reload: async (main) => {
			const result = await main.runner.reloadExtensions();
			if (result === null || result.errors.length > 0) throw new Error(`the extensions did not reload: ${JSON.stringify(result)}`);
			return { ...main, plugin: pluginOf(main.runner, 0) };
		},
		main: ({ ui = false, roots, before = [] } = {}) => boot(roots === undefined ? {} : { extensionRoots: roots }, before, ui),
		child: (parent, role) =>
			boot(
				{
					settings: settings.overlay({}, { derived: true }),
					model: modelRegistry.find("pool", role.model ?? "unlisted"),
					...(role.effort === undefined ? {} : { thinkingLevel: role.effort }),
					asyncJobManager: parent.session.asyncJobManager,
					requireYieldTool: true,
					agentId: role.id,
					agentDisplayName: role.name,
					agentName: role.name,
					parentAgentId: role.parentId,
					taskDepth: role.depth,
					extensionRoots: parent.session.extensionRootsProvider,
				},
				[],
				false,
			),
		close: async () => {
			for (const session of sessions.splice(0).reverse()) await session.dispose();
			AgentRegistry.resetGlobalForTests();
			provider.stop();
			host.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

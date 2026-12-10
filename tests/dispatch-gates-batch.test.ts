import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog";
import { type AgentSession, AuthStorage, ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	BoundedSet,
	createDispatchJudge,
	DISPATCH_JUDGE_ROLES,
	type DispatchCall,
	JUDGE_SHARED_ROLE,
	SPLIT_CHECK_ROLE,
} from "../extensions/_shared/dispatch-gates.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { MAIN_AGENT } from "./extension-harness.ts";

const HAIKU = getBundledModel("anthropic", "claude-haiku-4-5");
const SONNET = getBundledModel("anthropic", "claude-sonnet-4-5");

const settings = Settings.isolated({});

beforeEach(() => {
	settings.setModelRole(SPLIT_CHECK_ROLE, `${HAIKU.provider}/${HAIKU.id}`);
	settings.setModelRole(JUDGE_SHARED_ROLE, `${SONNET.provider}/${SONNET.id}`);
});

let poolReads = 0;
const auth = await AuthStorage.create(":memory:");
afterAll(() => auth.close());
const modelRegistry = new ModelRegistry(auth, undefined, { ignoreLocalModelConfig: true, settings, cacheDbPath: ":memory:" });
modelRegistry.getAvailable = () => {
	poolReads += 1;
	return [HAIKU, SONNET];
};
modelRegistry.getApiKey = async () => undefined;

const sessionManager = SessionManager.inMemory("/repo");
AgentRegistry.global().register({
	id: "Main",
	displayName: "Main",
	kind: "main",
	status: "running",
	sessionFile: "/tmp/dispatch-gates-batch.jsonl",
	session: {
		sessionId: sessionManager.getSessionId(),
		settings,
		sessionManager,
		modelRegistry,
		agent: { telemetry: undefined, metadataForProvider: () => undefined },
	} as unknown as AgentSession,
});
afterAll(() => AgentRegistry.resetGlobalForTests());

const ctx = stubExtensionContext({
	agent: MAIN_AGENT,
	sessionManager,
	modelRegistry,
});

const batch = (tag: string, size: number): DispatchCall => ({
	context: `batch ${tag}`,
	items: Array.from({ length: size }, (_, index) => ({
		name: `Item${index + 1}`,
		agent: "task:low",
		task: `${tag}: audit area ${index + 1}`,
	})),
});

function judge() {
	const failures: string[] = [];
	const inspect = createDispatchJudge({
		log: {
			info: () => {},
			warn: (message, data) => {
				if (message.endsWith("check failed")) failures.push(String(data?.error));
			},
		},
		logPrefix: "task-split-check",
		memory: new BoundedSet(),
	}).inspect;
	return { failures, inspect };
}

describe("dispatch gates resolve the judge's role models once per inspect", () => {
	test("one inspect of seven task items reads the model pool once per role, not once per item and role", async () => {
		const { failures, inspect } = judge();
		poolReads = 0;
		expect(await inspect(batch("first", 7), ctx)).toBeNull();
		expect(poolReads).toBe(DISPATCH_JUDGE_ROLES.length);
		expect(failures).toHaveLength(7);
		for (const failure of failures) {
			expect(
				failure.startsWith(`every model failed: ${HAIKU.provider}/${HAIKU.id}: no API key; ${SONNET.provider}/${SONNET.id}: no API key`),
			).toBe(true);
		}
	});

	test("the next inspect resolves the pool again and follows a role reassigned between batches", async () => {
		const { failures, inspect } = judge();
		poolReads = 0;
		await inspect(batch("second", 3), ctx);
		settings.setModelRole(SPLIT_CHECK_ROLE, `${SONNET.provider}/${SONNET.id}`);
		await inspect(batch("third", 3), ctx);
		expect(poolReads).toBe(2 * DISPATCH_JUDGE_ROLES.length);
		expect(failures.slice(0, 3).every((failure) => failure.includes(`every model failed: ${HAIKU.provider}/${HAIKU.id}`))).toBe(true);
		expect(failures.slice(3).every((failure) => failure.includes(`every model failed: ${SONNET.provider}/${SONNET.id}`))).toBe(true);
	});
});

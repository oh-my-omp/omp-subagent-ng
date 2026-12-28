import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { installCostGuard } from "../extensions/cost-guard/index.ts";
import { hostSessions } from "./extension-harness.ts";

const root = mkdtempSync(join(tmpdir(), "osm-cost-guard-host-"));
const host = hostSessions();
afterAll(() => {
	AgentRegistry.resetGlobalForTests();
	host.close();
	rmSync(root, { recursive: true, force: true });
});

test("the installed omp loads the completion() check into real Python and JavaScript cells", async () => {
	mkdirSync(join(root, ".omp"), { recursive: true });
	const overrides = { settings: { "omp-subagent-ng": { "preflight.budget": 1 } } };
	writeFileSync(join(root, ".omp", "plugin-overrides.json"), JSON.stringify(overrides));
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: join(root, "agent"),
		modelRegistry: host.modelRegistry,
		settings: Settings.isolated(),
		sessionManager: SessionManager.inMemory(root),
		extensions: [(pi) => installCostGuard(pi, () => async () => ({ kind: "text", text: "1: C" }))],
		disableExtensionDiscovery: true,
		toolNames: ["eval"],
		skills: [],
		rules: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
	});
	try {
		const evalTool = session.getToolByName("eval");
		if (evalTool === undefined) throw new Error("the session has no eval tool");
		const cells = {
			py: 'try:\n    completion("x")\nexcept Exception as error:\n    print(error)',
			js: 'try { await completion("x"); } catch (error) { console.log(error.message); }',
		};
		for (const [language, code] of Object.entries(cells)) {
			const { content } = await evalTool.execute(`cell-${language}`, { language, code });
			const text = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
			expect(text).toContain("This call was not run: it would bring the cost score of this eval cell");
			expect(text).not.toContain("does not load the call cost check");
		}
	} finally {
		await session.dispose();
	}
}, 60_000);

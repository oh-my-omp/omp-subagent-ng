import { describe, expect, test } from "bun:test";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { stubSessionHandle } from "./extension-harness.ts";

describe("extension harness AgentSessionHandle compatibility", () => {
	test("stubSessionHandle exposes reloadContext from the supplied handle", () => {
		const reloadContext: AgentSessionHandle["reloadContext"] = async () => {};
		const handle = stubSessionHandle({ reloadContext } as Pick<AgentSessionHandle, "reloadContext">);

		expect(handle.reloadContext).toBe(reloadContext);
	});
});

import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type ForkHost, forkHost, lastMessageIsToolResult, lastMessageMentions, type Reply, type WireRequest } from "./fork-task-host.ts";

const SCHEMA = { type: "object", required: ["report"], properties: { report: { type: "string" } } };

const forkInput = {
	context: "schema batch",
	tasks: [
		{ name: "Strict", task: "inspect a", workspace: "shared", outputSchema: SCHEMA },
		{ name: "Loose", task: "inspect b", workspace: "shared", outputSchema: SCHEMA, schemaMode: "permissive" },
		{ name: "Plain", task: "edit c", workspace: "isolated_from_caller" },
	],
};

function script(request: WireRequest): Reply {
	if (lastMessageMentions(request, "FORK-NOW")) return { kind: "call", id: "call_fork", name: "fork_task", input: forkInput };
	if (lastMessageIsToolResult(request)) return { kind: "text", text: "parent done" };
	return { kind: "text", text: "ack" };
}

const hosts: ForkHost[] = [];

afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
});

describe("fork_task schema mode and verification notice", () => {
	test("an explicit outputSchema makes the child strict unless schemaMode says otherwise; shared forks leave builds and tests to one gate", async () => {
		const host = await forkHost(script);
		hosts.push(host);
		const parent = await host.parent();
		await parent.session.prompt("FORK-NOW");
		const modes = Object.fromEntries(host.dispatched.map((item) => [item.name, item.schemaMode]));
		expect(modes).toEqual({ Strict: "strict", Loose: "permissive", Plain: undefined });

		const transcript = (name: string) => fs.readFile(path.join(host.artifactsDir(), `${name}.jsonl`), "utf8");
		const shared = await transcript("Strict");
		expect(shared).toContain("never an install or a whole-repository build, lint or test suite");
		expect(shared).not.toContain("Verification is explicitly required");
		const isolated = await transcript("Plain");
		expect(isolated).toContain("Verification is explicitly required");
		expect(isolated).not.toContain("never an install or a whole-repository build, lint or test suite");
	});
});

import { expect, test } from "bun:test";
import { resolveForkWorkspace } from "../extensions/_shared/workspace.ts";
import { DESCRIPTION, flowTopics } from "../extensions/flow/docs.ts";
import { refusal } from "../extensions/flow/eval-guard.ts";
import { paramsSchema } from "../extensions/fork-task/schema.ts";

test("fork_task paramsSchema accepts object outputSchema and only the two workspace values", () => {
	const parsed = paramsSchema.parse({
		context: "shared context",
		tasks: [
			{
				task: "check auth",
				workspace: "isolated_from_caller",
				outputSchema: {
					type: "object",
					properties: { report: { type: "string" } },
					required: ["report"],
				},
			},
		],
	});
	expect(parsed.tasks[0]?.workspace).toBe("isolated_from_caller");
	expect(parsed.tasks[0]?.outputSchema).toEqual({
		type: "object",
		properties: { report: { type: "string" } },
		required: ["report"],
	});

	expect(paramsSchema.safeParse({ context: "c", tasks: [{ task: "t", outputSchema: '{"type":"object"}' }] }).success).toBe(false);
	expect(paramsSchema.safeParse({ context: "c", tasks: [{ task: "t", workspace: "shared" }] }).success).toBe(true);
	expect(paramsSchema.safeParse({ context: "c", tasks: [{ task: "t", workspace: "isolated_from_source" }] }).success).toBe(false);
});

test("every flow topic a model is pointed to exists, and every topic is in the tool's index", () => {
	const topics = flowTopics();
	const named = (text: string): string[] => [...text.matchAll(/help:\/\/flow\/([\w-]+)/g)].flatMap((match) => match[1] ?? []);
	expect(named(DESCRIPTION).sort()).toEqual(Object.keys(topics).sort());
	const pointers = [...Object.values(topics), refusal(["agent"], "flow")].flatMap(named);
	expect(pointers.filter((topic) => topics[topic] === undefined)).toEqual([]);
});

test("resolveForkWorkspace isolates by default where it can and lets plan mode force a shared child", () => {
	expect(resolveForkWorkspace(undefined, false, false)).toEqual({ kind: "shared" });
	expect(resolveForkWorkspace(undefined, true, false)).toEqual({ kind: "isolated" });
	expect(resolveForkWorkspace("isolated_from_caller", false, false)).toEqual({ kind: "isolated" });
	expect(resolveForkWorkspace("shared", true, false)).toEqual({ kind: "shared" });
	expect(resolveForkWorkspace(undefined, true, true)).toEqual({ kind: "shared" });
	expect(resolveForkWorkspace("isolated_from_caller", true, true)).toEqual({ kind: "shared" });
});

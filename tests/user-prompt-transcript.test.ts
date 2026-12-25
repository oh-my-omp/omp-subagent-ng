import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type BranchNeed, createTranscriptReader, liveView, type RootView } from "../extensions/user-prompt-inject/transcript.ts";
import { USER_INTENT_ENTRY, type UserIntentSnapshot } from "../omomp-shared/user-intent.ts";
import { assistantToolCall } from "./extension-harness.ts";

const dir = mkdtempSync(join(tmpdir(), "osm-prompt-transcript-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const BOTH: BranchNeed = { prompts: true, answers: true };

function prompt(text: string, extra: Pick<UserMessage, "attribution" | "synthetic"> = { attribution: "user" }): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1, ...extra };
}

function askResult(question: string, answer: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `ask-${question}`,
		toolName: "ask",
		content: [{ type: "text", text: answer }],
		isError,
		details: { answers: [{ name: question, question, answer }] },
		timestamp: 1,
	};
}

function plain(view: RootView): { readonly prompts: readonly string[]; readonly answers: readonly string[] } {
	return { prompts: Array.from({ length: view.prompts.length }, (_, index) => view.prompts.at(index)), answers: view.answers };
}

async function session(): Promise<SessionManager> {
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage(prompt("seed"));
	manager.appendMessage(assistantToolCall("seed-read", "read", { path: "README.md" }));
	await manager.flush();
	return manager;
}

describe("user-prompt-inject transcript", () => {
	test("only the user's own non-empty prompts and successful ask answers are kept, in order", async () => {
		const manager = await session();
		manager.appendMessage(prompt("from the agent", { attribution: "agent" }));
		manager.appendMessage(prompt("synthetic nudge", { attribution: "user", synthetic: true }));
		manager.appendMessage(prompt("   "));
		manager.appendMessage(assistantToolCall("ask-Which DB?", "ask", {}));
		manager.appendMessage(askResult("Which DB?", "Postgres"));
		manager.appendMessage(askResult("Retry?", "yes", true));
		manager.appendMessage(prompt("  second request  "));
		await manager.flush();
		expect(plain(liveView(manager.getBranch(), BOTH))).toEqual({ prompts: ["seed", "second request"], answers: ["Which DB? → Postgres"] });
		expect(plain(liveView(manager.getBranch(), { prompts: false, answers: true }))).toEqual({
			prompts: [],
			answers: ["Which DB? → Postgres"],
		});
		expect(plain(liveView(manager.getBranch(), { prompts: true, answers: false }))).toEqual({
			prompts: ["seed", "second request"],
			answers: [],
		});
	});

	test("the file reader sees exactly the live branch after every persisted append, across branch switches", async () => {
		const manager = await session();
		const file = manager.getSessionFile();
		if (file === undefined) throw new Error("session is not persisted");
		const reader = createTranscriptReader();
		const steps: ReadonlyArray<() => void> = [
			() => manager.appendMessage(prompt("one")),
			() => manager.appendMessage(askResult("Scope?", "narrow")),
			() => manager.appendMessage(prompt("two")),
			() => {
				const fork = manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "toolResult");
				if (fork === undefined) throw new Error("no fork point");
				manager.branch(fork.id);
				manager.appendMessage(prompt("two, rewritten"));
			},
			() => manager.appendMessage(prompt("three")),
		];
		try {
			for (const step of steps) {
				step();
				await manager.flush();
				expect(plain(reader.read(file, BOTH))).toEqual(plain(liveView(manager.getBranch(), BOTH)));
			}
			expect(plain(reader.read(file, BOTH)).prompts).toEqual(["seed", "one", "two, rewritten", "three"]);
		} finally {
			reader.release();
		}
	});

	test("a torn trailing record is read only once it is complete", async () => {
		const manager = await session();
		const file = manager.getSessionFile();
		if (file === undefined) throw new Error("session is not persisted");
		const reader = createTranscriptReader();
		const leaf = manager.getLeafId();
		const record = JSON.stringify({
			type: "message",
			id: "torn0001",
			parentId: leaf,
			timestamp: new Date(2).toISOString(),
			message: prompt("torn"),
		});
		try {
			appendFileSync(file, record.slice(0, 40));
			expect(plain(reader.read(file, BOTH)).prompts).toEqual(["seed"]);
			appendFileSync(file, `${record.slice(40)}\n`);
			expect(plain(reader.read(file, BOTH)).prompts).toEqual(["seed", "torn"]);
		} finally {
			reader.release();
		}
	});

	test("a replaced or deleted transcript is reread from scratch, never merged with the old one", async () => {
		const first = await session();
		const second = SessionManager.create(dir, dir);
		second.appendMessage(prompt("other session"));
		second.appendMessage(assistantToolCall("other-read", "read", { path: "README.md" }));
		await second.flush();
		const file = first.getSessionFile();
		const otherFile = second.getSessionFile();
		if (file === undefined || otherFile === undefined) throw new Error("session is not persisted");
		const reader = createTranscriptReader();
		try {
			first.appendMessage(prompt("before replace"));
			await first.flush();
			expect(plain(reader.read(file, BOTH)).prompts).toEqual(["seed", "before replace"]);
			writeFileSync(file, await Bun.file(otherFile).text());
			reader.release();
			expect(plain(reader.read(file, BOTH)).prompts).toEqual(["other session"]);
			reader.release();
			rmSync(file);
			expect(plain(reader.read(file, BOTH))).toEqual({ prompts: [], answers: [] });
		} finally {
			reader.release();
		}
	});

	test("a rewrite the cursor cannot see by size or head is still reread: an atomic replace of a middle record, an in-place edit of the tail", async () => {
		const disown = (text: string, line: string): string =>
			text.replace(line, line.replace(' "', '"').replace('"attribution":"user"', '"attribution":"agent"'));
		for (const target of ["one ", "three "]) {
			const manager = await session();
			for (const text of ["one ", "two", "three "]) manager.appendMessage(prompt(text));
			await manager.flush();
			const file = manager.getSessionFile();
			const leaf = manager.getLeafId();
			if (file === undefined || leaf === null) throw new Error("session is not persisted");
			const reader = createTranscriptReader();
			try {
				expect(plain(reader.read(file, BOTH)).prompts).toEqual(["seed", "one", "two", "three"]);
				const before = readFileSync(file, "utf8");
				const line = before.split("\n").find((record) => record.includes(`"text":"${target}"`));
				if (line === undefined) throw new Error(`no record for ${target}`);
				const extra = JSON.stringify({
					type: "message",
					id: "four0001",
					parentId: leaf,
					timestamp: new Date(3).toISOString(),
					message: prompt("four"),
				});
				const after = `${disown(before, line)}${extra}\n`;
				expect(after.length).toBe(before.length + extra.length + 1);
				if (target === "one ") {
					writeFileSync(`${file}.next`, after);
					renameSync(`${file}.next`, file);
				} else {
					writeFileSync(file, after);
				}
				reader.release();
				expect(plain(reader.read(file, BOTH)).prompts).toEqual(
					["seed", "one", "two", "three", "four"].filter((text) => `${text} ` !== target),
				);
			} finally {
				reader.release();
			}
		}
	});

	test("an invalid header yields an empty view", () => {
		const file = join(dir, "not-a-session.jsonl");
		writeFileSync(
			file,
			`${JSON.stringify({ type: "message", id: "x" })}\n${JSON.stringify({ type: "message", id: "y", parentId: null, message: prompt("lost") })}\n`,
		);
		const reader = createTranscriptReader();
		try {
			expect(plain(reader.read(file, BOTH))).toEqual({ prompts: [], answers: [] });
		} finally {
			reader.release();
		}
	});

	test("intent view matches between live branch and file reader across snapshots, ask answers, and branch switches", async () => {
		const manager = await session();
		const file = manager.getSessionFile();
		if (file === undefined) throw new Error("session is not persisted");
		const need: BranchNeed = { prompts: false, answers: false, intent: true };
		const reader = createTranscriptReader();
		try {
			const u1 = manager.appendMessage(prompt("build reconciler"));
			const snap: UserIntentSnapshot = {
				version: 1,
				coveredThroughEntryId: u1,
				groups: [
					{
						id: "g1",
						topic: "Reconciler",
						status: "active",
						summary: "Build user-intent reconciler",
						anchors: [{ entryId: u1, quote: "build reconciler" }],
					},
				],
				rulings: [],
				openQuestions: [],
			};
			manager.appendCustomEntry(USER_INTENT_ENTRY, snap);
			const forkPoint = manager.getLeafId();
			manager.appendMessage(askResult("Scope?", "shared"));
			manager.appendMessage(prompt("keep clean context"));
			await manager.flush();
			expect(reader.read(file, need).intent).toEqual(liveView(manager.getBranch(), need).intent);
			expect(reader.read(file, need).intent.snapshot).toEqual(snap);
			expect(reader.read(file, need).intent.tail.length).toBe(2);

			if (forkPoint === null) throw new Error("missing forkPoint");
			manager.branch(forkPoint);
			manager.appendMessage(prompt("rewound tail"));
			await manager.flush();
			expect(reader.read(file, need).intent).toEqual(liveView(manager.getBranch(), need).intent);
			expect(reader.read(file, need).intent.tail.map((t) => (t.kind === "user" ? t.text : ""))).toEqual(["rewound tail"]);
		} finally {
			reader.release();
		}
	});
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { deriveFromBaseline, finalizeStaging } from "../extensions/fork-task/staging.ts";

let dir: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "osm-staging-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

type Line = Record<string, unknown>;

async function stage(lines: readonly Line[], name = "fork.jsonl"): Promise<string> {
	const file = path.join(dir, name);
	await fs.writeFile(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
	return file;
}

async function records(file: string): Promise<Line[]> {
	return (await fs.readFile(file, "utf8"))
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as Line);
}

const HEADER = { type: "session", version: 3, id: "s1", cwd: "/source", additionalDirectories: ["/extra"] };

describe("finalizeStaging", () => {
	test("drops the parent's runtime state and re-parents what hung on it", async () => {
		const file = await stage([
			HEADER,
			{ type: "session_init", id: "init", parentId: null },
			{ type: "model_change", id: "m", parentId: "init" },
			{ type: "message", id: "u1", parentId: "m", message: { role: "user" } },
			{ type: "thinking_level_change", id: "t", parentId: "u1" },
			{ type: "service_tier_change", id: "st", parentId: "t" },
			{ type: "message", id: "a1", parentId: "st", message: { role: "assistant" } },
		]);
		const finalized = await finalizeStaging(file, { cwd: "/caller", isolated: false, preShakeIds: undefined, leafId: "st" });
		const out = await records(file);
		expect(out.map((line) => line.id ?? line.type)).toEqual(["s1", "u1", "a1"]);
		expect(out[1]?.parentId).toBeNull();
		expect(out[2]?.parentId).toBe("u1");
		expect(finalized.leafId).toBe("u1");
	});

	test("a shared child binds to the caller's cwd and keeps additional directories", async () => {
		const file = await stage([HEADER, { type: "message", id: "u1", parentId: null }]);
		await finalizeStaging(file, { cwd: "/caller", isolated: false, preShakeIds: undefined });
		const [header] = await records(file);
		expect(header).toMatchObject({ type: "session", cwd: "/caller", additionalDirectories: ["/extra"], version: 3 });
	});

	test("an isolated child gets a blank cwd and no additional directories", async () => {
		const file = await stage([HEADER, { type: "message", id: "u1", parentId: null }]);
		await finalizeStaging(file, { cwd: "/caller", isolated: true, preShakeIds: undefined });
		const [header] = await records(file);
		expect(header?.cwd).toBe("");
		expect(header).not.toHaveProperty("additionalDirectories");
	});

	test("a compaction whose firstKeptEntryId was dropped points at the next surviving entry", async () => {
		const file = await stage([
			HEADER,
			{ type: "message", id: "u1", parentId: null },
			{ type: "model_change", id: "m", parentId: "u1" },
			{ type: "message", id: "u2", parentId: "m" },
			{ type: "compaction", id: "c", parentId: "u2", firstKeptEntryId: "m" },
		]);
		await finalizeStaging(file, { cwd: "/caller", isolated: false, preShakeIds: undefined });
		const compaction = (await records(file)).find((line) => line.id === "c");
		expect(compaction?.firstKeptEntryId).toBe("u2");
	});

	test("only a session_exit the shake added is dropped; one that predates the shake stays", async () => {
		const file = await stage([
			HEADER,
			{ type: "custom", id: "old-exit", parentId: null, customType: "session_exit" },
			{ type: "message", id: "u1", parentId: "old-exit" },
			{ type: "custom", id: "shake-exit", parentId: "u1", customType: "session_exit" },
			{ type: "message", id: "shake-summary", parentId: "shake-exit" },
		]);
		await finalizeStaging(file, { cwd: "/caller", isolated: false, preShakeIds: new Set(["old-exit", "u1"]) });
		const out = await records(file);
		expect(out.map((line) => line.id)).toEqual(["s1", "old-exit", "u1", "shake-summary"]);
		expect(out[3]?.parentId).toBe("u1");
	});

	test("records that are not session entries pass through byte for byte", async () => {
		const title = { type: "title", text: "padded ".repeat(10) };
		const file = await stage([title, HEADER, { type: "message", id: "u1", parentId: null, extra: { nested: [1, 2] } }]);
		await finalizeStaging(file, { cwd: "/caller", isolated: false, preShakeIds: undefined });
		const out = await records(file);
		expect(out[0]).toEqual(title);
		expect(out[2]).toEqual({ type: "message", id: "u1", parentId: null, extra: { nested: [1, 2] } });
	});

	test("a transcript without a session header is refused and left untouched", async () => {
		const file = await stage([{ type: "message", id: "u1", parentId: null }]);
		const before = await fs.readFile(file, "utf8");
		await expect(finalizeStaging(file, { cwd: "/caller", isolated: false, preShakeIds: undefined })).rejects.toThrow("no session header");
		expect(await fs.readFile(file, "utf8")).toBe(before);
		expect(await fs.readdir(dir)).toEqual(["fork.jsonl"]);
	});

	test("multi-byte text survives the batched rewrite", async () => {
		const text = "分叉任务🙂".repeat(200_000);
		const file = await stage([HEADER, { type: "message", id: "u1", parentId: null, text }]);
		await finalizeStaging(file, { cwd: "/caller", isolated: false, preShakeIds: undefined });
		expect((await records(file))[1]?.text).toBe(text);
	});

	test("streams untouched huge single-line records without quadratic memory blowup and still rewrites surrounding entries", async () => {
		const hugeSize = 64 * 1024 * 1024;
		const file = path.join(dir, "huge.jsonl");
		const handle = await fs.open(file, "w");
		try {
			await handle.write(`${JSON.stringify(HEADER)}\n`);
			await handle.write(`${JSON.stringify({ type: "session_init", id: "dead0001", parentId: null })}\n`);
			await handle.write(`${JSON.stringify({ type: "message", id: "keep0001", parentId: "dead0001", message: { role: "user" } })}\n`);
			await handle.write(
				'{"type":"message","id":"huge0001","parentId":"keep0001","message":{"role":"toolResult","toolName":"eval","content":[{"type":"text","text":"',
			);
			const block = Buffer.alloc(1024 * 1024, 0x41);
			for (let i = 0; i < 64; i++) await handle.write(block);
			await handle.write('"}]}}\n');
			await handle.write(`${JSON.stringify({ type: "model_change", id: "dead0002", parentId: "huge0001" })}\n`);
			await handle.write(`${JSON.stringify({ type: "message", id: "tail0001", parentId: "dead0002", message: { role: "assistant" } })}\n`);
		} finally {
			await handle.close();
		}
		const rssBefore = process.memoryUsage().rss;
		const finalized = await finalizeStaging(file, { cwd: "/caller", isolated: false, preShakeIds: undefined, leafId: "tail0001" });
		const rssDeltaMB = (process.memoryUsage().rss - rssBefore) / 1048576;
		expect(rssDeltaMB).toBeLessThan(128);
		expect(finalized.leafId).toBe("tail0001");
		const stat = await fs.stat(file);
		expect(stat.size).toBeGreaterThan(hugeSize);
		const fd = await fs.open(file, "r");
		try {
			const headBuf = Buffer.alloc(512);
			const { bytesRead: headLen } = await fd.read(headBuf, 0, headBuf.length, 0);
			const headLines = headBuf.subarray(0, headLen).toString("utf8").split("\n");
			expect(JSON.parse(headLines[0]!)).toMatchObject({ type: "session", cwd: "/caller" });
			expect(JSON.parse(headLines[1]!)).toMatchObject({ id: "keep0001", parentId: null });
			const tailBuf = Buffer.alloc(512);
			const { bytesRead: tailLen } = await fd.read(tailBuf, 0, tailBuf.length, stat.size - 512);
			const tailLines = tailBuf.subarray(0, tailLen).toString("utf8").trim().split("\n");
			expect(JSON.parse(tailLines.at(-1)!)).toMatchObject({ id: "tail0001", parentId: "huge0001" });
		} finally {
			await fd.close();
		}
	});
});

describe("deriveFromBaseline", () => {
	test("derives shared and isolated children that load cleanly and keep their inode on append", async () => {
		const sourceFile = path.join(dir, "source.jsonl");
		const source = await SessionManager.open(sourceFile, dir);
		source.setSessionName("Baseline title", "user");
		source.appendModelChange("anthropic", "claude-sonnet-4-5");
		source.appendMessage({ role: "user", content: [{ type: "text", text: "x".repeat(4096) }], timestamp: 1000 });
		source.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "y".repeat(4096) }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 10,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 30,
				cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
			},
			stopReason: "stop",
			timestamp: 1001,
		});
		source.appendThinkingLevelChange("high");
		await source.flush();
		await source.close();

		const baseDir = path.join(dir, "base");
		await fs.mkdir(baseDir, { recursive: true });
		const baseFile = path.join(baseDir, "fork.jsonl");
		const callerCwd = path.join(dir, "caller");
		await fs.mkdir(callerCwd, { recursive: true });
		const manager = await SessionManager.forkFrom(sourceFile, callerCwd, baseDir, undefined, {
			copyArtifacts: false,
			suppressBreadcrumb: true,
			sessionFile: baseFile,
			resetInheritedCost: true,
			repairInterruptedTail: true,
		});
		const usedIds = new Set(manager.getEntries().map((entry) => entry.id));
		const rawLeafId = manager.getLeafId();
		await manager.close();

		const finalized = await finalizeStaging(baseFile, {
			cwd: callerCwd,
			isolated: false,
			preShakeIds: undefined,
			leafId: rawLeafId,
		});
		const baseline = { ...finalized, usedIds };

		const sharedFile = path.join(dir, "shared", "fork.jsonl");
		const isolatedFile = path.join(dir, "isolated", "fork.jsonl");
		const sharedDerived = await deriveFromBaseline(baseline, sharedFile, {
			cwd: callerCwd,
			isolated: false,
			noticeContent: "shared notice",
			noticeTimestamp: 2001,
		});
		const isolatedDerived = await deriveFromBaseline(baseline, isolatedFile, {
			cwd: callerCwd,
			isolated: true,
			noticeContent: "isolated notice",
			noticeTimestamp: 2002,
		});

		const sharedLoaded = await loadSessionFile(sharedFile);
		const isolatedLoaded = await loadSessionFile(isolatedFile);
		expect(sharedLoaded.malformedRecords).toBe(0);
		expect(sharedLoaded.invalidHeader).toBe(false);
		expect(isolatedLoaded.malformedRecords).toBe(0);
		expect(isolatedLoaded.invalidHeader).toBe(false);

		const sharedHeader = sharedLoaded.entries[0];
		const isolatedHeader = isolatedLoaded.entries[0];
		expect(sharedHeader?.type).toBe("session");
		expect(isolatedHeader?.type).toBe("session");
		if (sharedHeader?.type === "session" && isolatedHeader?.type === "session") {
			expect(sharedHeader.id).not.toBe(isolatedHeader.id);
			expect(sharedHeader.id).not.toBe(baseline.baseHeader.id);
			expect(sharedHeader.cwd).toBe(callerCwd);
			expect(isolatedHeader.cwd).toBe("");
			expect(isolatedHeader.additionalDirectories).toBeUndefined();
			expect(sharedHeader.title).toBe("Baseline title");
			expect(isolatedHeader.title).toBe("Baseline title");
		}

		const sharedTail = sharedLoaded.entries.slice(-2);
		const isolatedTail = isolatedLoaded.entries.slice(-2);
		expect(sharedTail[0]).toMatchObject({ type: "custom", customType: USER_TODO_EDIT_CUSTOM_TYPE, parentId: baseline.leafId });
		expect(sharedTail[1]).toMatchObject({
			type: "message",
			id: sharedDerived.notice.entryId,
			parentId: sharedTail[0]?.type === "custom" ? sharedTail[0].id : undefined,
			message: { role: "developer", content: "shared notice", timestamp: 2001 },
		});
		expect(isolatedTail[0]).toMatchObject({ type: "custom", customType: USER_TODO_EDIT_CUSTOM_TYPE, parentId: baseline.leafId });
		expect(isolatedTail[1]).toMatchObject({
			type: "message",
			id: isolatedDerived.notice.entryId,
			parentId: isolatedTail[0]?.type === "custom" ? isolatedTail[0].id : undefined,
			message: { role: "developer", content: "isolated notice", timestamp: 2002 },
		});

		const sharedBodyOffset = baseline.headerOffset + baseline.headerLineBytes + 1;
		const [baseBytes, sharedBytes, isolatedBytes] = await Promise.all([
			fs.readFile(baseFile),
			fs.readFile(sharedFile),
			fs.readFile(isolatedFile),
		]);
		expect(sharedBytes.subarray(sharedBodyOffset, baseBytes.length).equals(baseBytes.subarray(sharedBodyOffset))).toBe(true);
		expect(isolatedBytes.subarray(sharedBodyOffset, baseBytes.length).equals(baseBytes.subarray(sharedBodyOffset))).toBe(true);

		for (const file of [sharedFile, isolatedFile]) {
			const inoBefore = (await fs.stat(file)).ino;
			const child = await SessionManager.open(file, path.dirname(file));
			const beforeCount = child.getEntries().length;
			child.appendMessage({ role: "user", content: [{ type: "text", text: "child turn" }], timestamp: 3000 });
			await child.flush();
			await child.close();
			expect((await fs.stat(file)).ino).toBe(inoBefore);
			const reloaded = await loadSessionFile(file);
			expect(reloaded.malformedRecords).toBe(0);
			expect(reloaded.entries.length).toBe(beforeCount + 2);
		}
	});

	test("refuses header overflow without leaving a partial target file", async () => {
		const file = await stage([
			{ type: "session", version: 3, id: "01940000-0000-7000-8000-000000000001", timestamp: "2026-12-08T00:00:00.000Z", cwd: "/a" },
			{ type: "message", id: "u1", parentId: null },
		]);
		const finalized = await finalizeStaging(file, { cwd: "/a", isolated: false, preShakeIds: undefined, leafId: "u1" });
		const target = path.join(dir, "overflow", "fork.jsonl");
		await expect(
			deriveFromBaseline({ ...finalized, usedIds: new Set(["u1"]) }, target, {
				cwd: `/much/longer/working/directory/${"x".repeat(80)}`,
				isolated: false,
				noticeContent: "notice",
				noticeTimestamp: 1,
			}),
		).rejects.toThrow("exceeds baseline budget");
		await expect(fs.access(target)).rejects.toThrow();
	});
});

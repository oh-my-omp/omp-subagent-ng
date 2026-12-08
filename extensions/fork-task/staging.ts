import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { currentRuntimeIdentity } from "@oh-my-pi/pi-coding-agent/session/runtime-identity";
import { mintSessionId } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { generateId } from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";

const sessionHeaderSchema = z
	.object({ type: z.literal("session"), cwd: z.string(), additionalDirectories: z.array(z.string()).optional() })
	.passthrough();
export type SessionHeaderRecord = z.infer<typeof sessionHeaderSchema>;

const sessionEntrySchema = z
	.object({
		type: z.string(),
		id: z.string(),
		parentId: z.string().nullable().optional(),
		customType: z.string().optional(),
		firstKeptEntryId: z.string().optional(),
	})
	.passthrough();
type SessionEntryRecord = z.infer<typeof sessionEntrySchema>;

export type FinalizedStaging = {
	readonly file: string;
	readonly headerOffset: number;
	readonly headerLineBytes: number;
	readonly baseHeader: SessionHeaderRecord;
	readonly leafId: string | null;
};

export type FinalizeStagingOptions = {
	readonly cwd: string;
	readonly isolated: boolean;
	readonly preShakeIds: ReadonlySet<string> | undefined;
	readonly leafId?: string | null;
};

export type ForkBaseline = FinalizedStaging & {
	readonly usedIds: ReadonlySet<string>;
};

export type DeriveFromBaselineOptions = {
	readonly cwd: string;
	readonly isolated: boolean;
	readonly noticeContent: string;
	readonly noticeTimestamp: number;
};

export type DerivedFork = {
	readonly staging: string;
	readonly notice: { readonly entryId: string; readonly timestamp: number };
};

const RUNTIME_STATE_TYPES: Record<string, true> = {
	session_init: true,
	model_change: true,
	thinking_level_change: true,
	service_tier_change: true,
};

const SESSION_EXIT_CUSTOM_TYPE = "session_exit";

const BASE_TYPE_NEEDLES: readonly Buffer[] = Object.keys(RUNTIME_STATE_TYPES).map((type) => Buffer.from(JSON.stringify(type), "utf8"));
const SESSION_EXIT_NEEDLE = Buffer.from(JSON.stringify(SESSION_EXIT_CUSTOM_TYPE), "utf8");

const FLUSH_BYTES = 1 << 18;
const CHUNK_BYTES = 1 << 22;
const NEWLINE = 0x0a;
const SPACE = 0x20;
const NEWLINE_BUF = Buffer.from([NEWLINE]);

async function writeAll(handle: fs.FileHandle, bytes: Buffer, label: string): Promise<void> {
	let written = 0;
	while (written < bytes.length) {
		const { bytesWritten } = await handle.write(bytes, written, bytes.length - written);
		if (bytesWritten === 0) throw new Error(`fork_task: writing ${label} made no progress`);
		written += bytesWritten;
	}
}

async function writeAllAt(handle: fs.FileHandle, bytes: Buffer, position: number, label: string): Promise<void> {
	let written = 0;
	while (written < bytes.length) {
		const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, position + written);
		if (bytesWritten === 0) throw new Error(`fork_task: writing ${label} made no progress`);
		written += bytesWritten;
	}
}

async function readExactAt(handle: fs.FileHandle, position: number, length: number, label: string): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
		if (bytesRead === 0) throw new Error(`fork_task: unexpected EOF while reading ${label}`);
		offset += bytesRead;
	}
	return buffer;
}

function bufferContainsAny(haystack: Buffer, needles: readonly Buffer[]): boolean {
	for (const needle of needles) {
		if (haystack.indexOf(needle) !== -1) return true;
	}
	return false;
}

function maxNeedleLength(needles: readonly Buffer[]): number {
	let max = 0;
	for (const needle of needles) {
		if (needle.length > max) max = needle.length;
	}
	return max;
}

export async function finalizeStaging(file: string, options: FinalizeStagingOptions): Promise<FinalizedStaging> {
	const temp = `${file}.rewrite`;
	const source = await fs.open(file);
	let target: fs.FileHandle;
	try {
		target = await fs.open(temp, "w");
	} catch (error) {
		await source.close().catch(() => {});
		throw error;
	}
	const outChunks: Buffer[] = [];
	let outBuffered = 0;
	let outPosition = 0;
	const flush = async (): Promise<void> => {
		if (outChunks.length === 0) return;
		const bytes = outChunks.length === 1 ? outChunks[0]! : Buffer.concat(outChunks, outBuffered);
		outChunks.length = 0;
		outBuffered = 0;
		await writeAll(target, bytes, temp);
	};
	const emitLine = (line: Buffer): Promise<void> | undefined => {
		outChunks.push(line, NEWLINE_BUF);
		outBuffered += line.length + 1;
		outPosition += line.length + 1;
		if (outBuffered >= FLUSH_BYTES) return flush();
		return undefined;
	};
	const streamCopyRange = async (start: number, end: number, copyBuf: Buffer): Promise<void> => {
		await flush();
		let pos = start;
		while (pos < end) {
			const toRead = Math.min(copyBuf.length, end - pos);
			const { bytesRead } = await source.read(copyBuf, 0, toRead, pos);
			if (bytesRead === 0) throw new Error(`fork_task: unexpected EOF while streaming ${file}`);
			await writeAll(target, copyBuf.subarray(0, bytesRead), temp);
			pos += bytesRead;
			outPosition += bytesRead;
		}
		await writeAll(target, NEWLINE_BUF, temp);
		outPosition += 1;
	};

	const dropped = new Map<string, string | null>();
	const nextSurviving = new Map<string, string>();
	const needles: Buffer[] = options.preShakeIds !== undefined ? [...BASE_TYPE_NEEDLES, SESSION_EXIT_NEEDLE] : [...BASE_TYPE_NEEDLES];
	const survivingParent = (id: string | null): string | null => {
		let current = id;
		while (current !== null && dropped.has(current)) current = dropped.get(current) ?? null;
		return current;
	};
	let headerMeta: { readonly offset: number; readonly lineBytes: number; readonly record: SessionHeaderRecord } | undefined;
	let pendingDropped: string[] = [];

	const processLine = (lineBytes: Buffer): Promise<void> | undefined => {
		if (lineBytes.length === 0) return undefined;
		if (headerMeta !== undefined && pendingDropped.length === 0 && !bufferContainsAny(lineBytes, needles)) {
			return emitLine(lineBytes);
		}
		const record: unknown = JSON.parse(lineBytes.toString("utf8"));
		const header = headerMeta !== undefined ? undefined : sessionHeaderSchema.safeParse(record);
		if (header?.success) {
			const next: SessionHeaderRecord = { ...header.data, cwd: options.isolated ? "" : options.cwd };
			if (options.isolated) delete next.additionalDirectories;
			const encoded = Buffer.from(JSON.stringify(next), "utf8");
			headerMeta = { offset: outPosition, lineBytes: encoded.length, record: next };
			return emitLine(encoded);
		}
		const parsed = sessionEntrySchema.safeParse(record);
		if (!parsed.success) {
			return emitLine(lineBytes);
		}
		const entry = parsed.data;
		const addedByShake = options.preShakeIds !== undefined && !options.preShakeIds.has(entry.id);
		const drop =
			RUNTIME_STATE_TYPES[entry.type] === true ||
			(addedByShake && entry.type === "custom" && entry.customType === SESSION_EXIT_CUSTOM_TYPE);
		if (drop) {
			dropped.set(entry.id, entry.parentId ?? null);
			needles.push(Buffer.from(JSON.stringify(entry.id), "utf8"));
			pendingDropped.push(entry.id);
			return undefined;
		}
		for (const id of pendingDropped) nextSurviving.set(id, entry.id);
		pendingDropped = [];
		let changed = false;
		const next: SessionEntryRecord = { ...entry };
		if (next.parentId && dropped.has(next.parentId)) {
			next.parentId = survivingParent(next.parentId);
			changed = true;
		}
		if (next.firstKeptEntryId && dropped.has(next.firstKeptEntryId)) {
			const replacement = nextSurviving.get(next.firstKeptEntryId);
			if (replacement) {
				next.firstKeptEntryId = replacement;
				changed = true;
			}
		}
		return emitLine(changed ? Buffer.from(JSON.stringify(next), "utf8") : lineBytes);
	};

	const readBuf = Buffer.allocUnsafe(CHUNK_BYTES);
	let copyBuf: Buffer | undefined;
	let readPos = 0;
	let lineStart = 0;
	let carryParts: Buffer[] = [];
	let carryBytes = 0;
	let streamingHuge = false;
	let hugeMatched = false;
	let hugeTail = Buffer.alloc(0);
	let failure: unknown;

	try {
		for (;;) {
			const { bytesRead } = await source.read(readBuf, 0, CHUNK_BYTES, readPos);
			if (bytesRead === 0) break;
			const chunkStart = readPos;
			readPos += bytesRead;
			let cursor = 0;
			while (cursor < bytesRead) {
				const nl = readBuf.indexOf(NEWLINE, cursor);
				const found = nl !== -1 && nl < bytesRead;
				const sliceEnd = found ? nl : bytesRead;
				const slice = readBuf.subarray(cursor, sliceEnd);
				if (streamingHuge) {
					if (!hugeMatched && headerMeta !== undefined && pendingDropped.length === 0) {
						const overlap = maxNeedleLength(needles) - 1;
						const probe = hugeTail.length > 0 ? Buffer.concat([hugeTail, slice]) : slice;
						if (bufferContainsAny(probe, needles)) {
							hugeMatched = true;
							hugeTail = Buffer.alloc(0);
						} else if (!found) {
							hugeTail = overlap > 0 ? Buffer.from(probe.subarray(Math.max(0, probe.length - overlap))) : Buffer.alloc(0);
						}
					}
					if (!found) break;
					const lineEnd = chunkStart + nl;
					const canStream = !hugeMatched && headerMeta !== undefined && pendingDropped.length === 0;
					streamingHuge = false;
					hugeMatched = false;
					hugeTail = Buffer.alloc(0);
					if (canStream) {
						copyBuf ??= Buffer.allocUnsafe(CHUNK_BYTES);
						await streamCopyRange(lineStart, lineEnd, copyBuf);
					} else {
						const fullLine = await readExactAt(source, lineStart, lineEnd - lineStart, file);
						await processLine(fullLine);
					}
					cursor = nl + 1;
					lineStart = chunkStart + cursor;
					continue;
				}
				if (found) {
					if (carryParts.length === 0) {
						const flushing = processLine(slice);
						if (flushing) await flushing;
					} else {
						carryParts.push(Buffer.from(slice));
						carryBytes += slice.length;
						const fullLine = Buffer.concat(carryParts, carryBytes);
						carryParts = [];
						carryBytes = 0;
						const flushing = processLine(fullLine);
						if (flushing) await flushing;
					}
					cursor = nl + 1;
					lineStart = chunkStart + cursor;
					continue;
				}
				if (carryBytes + slice.length > CHUNK_BYTES) {
					const overlap = maxNeedleLength(needles) - 1;
					streamingHuge = true;
					hugeMatched = false;
					if (headerMeta !== undefined && pendingDropped.length === 0) {
						let tail = Buffer.alloc(0);
						for (const part of carryParts) {
							const probe = tail.length > 0 ? Buffer.concat([tail, part]) : part;
							if (bufferContainsAny(probe, needles)) {
								hugeMatched = true;
								break;
							}
							tail = overlap > 0 ? Buffer.from(probe.subarray(Math.max(0, probe.length - overlap))) : Buffer.alloc(0);
						}
						if (!hugeMatched) {
							const probe = tail.length > 0 ? Buffer.concat([tail, slice]) : slice;
							if (bufferContainsAny(probe, needles)) {
								hugeMatched = true;
							} else {
								hugeTail = overlap > 0 ? Buffer.from(probe.subarray(Math.max(0, probe.length - overlap))) : Buffer.alloc(0);
							}
						}
					}
					carryParts = [];
					carryBytes = 0;
					break;
				}
				carryParts.push(Buffer.from(slice));
				carryBytes += slice.length;
				break;
			}
			await flush();
		}
		if (streamingHuge) {
			const canStream = !hugeMatched && headerMeta !== undefined && pendingDropped.length === 0;
			if (canStream) {
				copyBuf ??= Buffer.allocUnsafe(CHUNK_BYTES);
				await streamCopyRange(lineStart, readPos, copyBuf);
			} else {
				const fullLine = await readExactAt(source, lineStart, readPos - lineStart, file);
				await processLine(fullLine);
			}
		} else if (carryBytes > 0) {
			await processLine(carryParts.length === 1 ? carryParts[0]! : Buffer.concat(carryParts, carryBytes));
		}
		await flush();
	} catch (error) {
		failure = error;
	}
	for (const handle of [target, source]) {
		try {
			await handle.close();
		} catch (error) {
			if (failure === undefined) failure = error;
		}
	}
	if (failure !== undefined || headerMeta === undefined) {
		await fs.rm(temp, { force: true }).catch(() => {});
		if (failure !== undefined) throw failure;
		throw new Error(`fork_task: ${file} has no session header`);
	}
	await fs.rename(temp, file);
	return {
		file,
		headerOffset: headerMeta.offset,
		headerLineBytes: headerMeta.lineBytes,
		baseHeader: headerMeta.record,
		leafId: survivingParent(options.leafId ?? null),
	};
}

export async function deriveFromBaseline(
	baseline: ForkBaseline,
	targetFile: string,
	options: DeriveFromBaselineOptions,
): Promise<DerivedFork> {
	await fs.mkdir(path.dirname(targetFile), { recursive: true });
	const header: SessionHeaderRecord = {
		...baseline.baseHeader,
		id: mintSessionId(),
		timestamp: new Date().toISOString(),
		cwd: options.isolated ? "" : options.cwd,
	};
	if (options.isolated) delete header.additionalDirectories;
	const headerJson = JSON.stringify(header);
	const headerJsonBytes = Buffer.byteLength(headerJson, "utf8");
	if (headerJsonBytes > baseline.headerLineBytes) {
		throw new Error(
			`fork_task: derived session header (${headerJsonBytes} bytes) exceeds baseline budget (${baseline.headerLineBytes} bytes)`,
		);
	}
	const headerBuf = Buffer.alloc(baseline.headerLineBytes, SPACE);
	headerBuf.write(headerJson, 0, "utf8");

	const allocated = new Set<string>();
	const ids = {
		has: (candidate: string): boolean => baseline.usedIds.has(candidate) || allocated.has(candidate),
	};
	const todoId = generateId(ids);
	allocated.add(todoId);
	const noticeId = generateId(ids);
	allocated.add(noticeId);
	const runtime = currentRuntimeIdentity();
	const entryTimestamp = new Date().toISOString();
	const todoEntry = {
		type: "custom",
		customType: USER_TODO_EDIT_CUSTOM_TYPE,
		data: { phases: [] },
		id: todoId,
		parentId: baseline.leafId,
		timestamp: entryTimestamp,
		runtime,
	};
	const noticeEntry = {
		type: "message",
		id: noticeId,
		parentId: todoId,
		timestamp: entryTimestamp,
		runtime,
		message: {
			role: "developer",
			content: options.noticeContent,
			attribution: "agent",
			timestamp: options.noticeTimestamp,
		},
	};
	const tailBuf = Buffer.from(`${JSON.stringify(todoEntry)}\n${JSON.stringify(noticeEntry)}\n`, "utf8");

	await fs.copyFile(baseline.file, targetFile, constants.COPYFILE_FICLONE);
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(targetFile, "r+");
		const { size } = await handle.stat();
		await writeAllAt(handle, headerBuf, baseline.headerOffset, targetFile);
		await writeAllAt(handle, tailBuf, size, targetFile);
		const closing = handle;
		handle = undefined;
		await closing.close();
	} catch (error) {
		if (handle) await handle.close().catch(() => {});
		await fs.rm(targetFile, { force: true }).catch(() => {});
		throw error;
	}
	return {
		staging: targetFile,
		notice: { entryId: noticeId, timestamp: options.noticeTimestamp },
	};
}

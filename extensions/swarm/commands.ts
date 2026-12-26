import { parseExpression } from "@babel/parser";
import type { Expression, Node, SpreadElement } from "@babel/types";
import { z } from "@oh-my-pi/omptype/zod";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "@oh-my-pi/pi-coding-agent/config/model-selector";
import { isShellEnvironmentAssignment, lexShellCommand, type ShellToken } from "@oh-my-pi/pi-coding-agent/tools/shell-tokenize";
import { astMatch } from "@oh-my-pi/pi-natives";
import { normalizePython, pythonCallee } from "../_shared/eval-python.ts";

export type CompletionRejection =
	| { readonly kind: "colon_collision"; readonly requested: string; readonly tier: string }
	| { readonly kind: "omitted" }
	| { readonly kind: "dynamic"; readonly expression: string }
	| { readonly kind: "disallowed_model"; readonly requested: string };

export type CommandVerdict =
	| { readonly kind: "inspect" }
	| { readonly kind: "refuse"; readonly offender: string }
	| { readonly kind: "wait"; readonly offender: string }
	| { readonly kind: "completion_model"; readonly offender: string; readonly rejection: CompletionRejection };

const INSPECT: CommandVerdict = { kind: "inspect" };

type Table<T> = Readonly<Record<string, T>>;

function lookup<T>(table: Table<T>, key: string): T | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}

const READERS: Table<true> = {
	"[": true,
	"[[": true,
	ag: true,
	ack: true,
	b2sum: true,
	base64: true,
	basename: true,
	bat: true,
	break: true,
	cal: true,
	cat: true,
	cd: true,
	cksum: true,
	cloc: true,
	cmp: true,
	column: true,
	comm: true,
	continue: true,
	cut: true,
	date: true,
	declare: true,
	df: true,
	diff: true,
	dirname: true,
	du: true,
	echo: true,
	egrep: true,
	exit: true,
	export: true,
	expr: true,
	false: true,
	fd: true,
	fgrep: true,
	file: true,
	fold: true,
	grep: true,
	groups: true,
	head: true,
	hexdump: true,
	hostname: true,
	id: true,
	jq: true,
	join: true,
	less: true,
	let: true,
	local: true,
	ls: true,
	lsof: true,
	md5: true,
	md5sum: true,
	more: true,
	nl: true,
	nproc: true,
	od: true,
	paste: true,
	pgrep: true,
	popd: true,
	printenv: true,
	printf: true,
	ps: true,
	pushd: true,
	pwd: true,
	read: true,
	readlink: true,
	realpath: true,
	return: true,
	rev: true,
	rg: true,
	scc: true,
	seq: true,
	set: true,
	sha1sum: true,
	sha256sum: true,
	sha512sum: true,
	shasum: true,
	shift: true,
	stat: true,
	strings: true,
	sw_vers: true,
	tac: true,
	tail: true,
	test: true,
	tokei: true,
	tr: true,
	tree: true,
	true: true,
	type: true,
	uname: true,
	uniq: true,
	unset: true,
	uptime: true,
	wc: true,
	whereis: true,
	which: true,
	whoami: true,
	xxd: true,
};

const CONTROL_WORDS: readonly string[] = ["!", "{", "}", "if", "then", "else", "elif", "do", "while", "until", "time"];

const LIST_ONLY_SEGMENTS: Table<true> = { for: true, select: true, case: true, done: true, fi: true, esac: true, function: true };

const WRAPPERS: Table<true> = { nice: true, nohup: true, stdbuf: true, builtin: true, exec: true, timeout: true, xargs: true };

const WRAPPER_VALUE_FLAGS: Table<Table<true>> = {
	timeout: { "-s": true, "--signal": true, "-k": true, "--kill-after": true },
	xargs: {
		"-n": true,
		"-I": true,
		"-L": true,
		"-P": true,
		"-d": true,
		"-s": true,
		"-E": true,
		"-a": true,
		"--max-args": true,
		"--max-procs": true,
		"--delimiter": true,
		"--arg-file": true,
	},
	nice: { "-n": true },
	stdbuf: { "-i": true, "-o": true, "-e": true },
};

const GIT_READS: Table<true> = {
	blame: true,
	"cat-file": true,
	"check-attr": true,
	"check-ignore": true,
	cherry: true,
	"count-objects": true,
	describe: true,
	diff: true,
	"for-each-ref": true,
	grep: true,
	help: true,
	log: true,
	"ls-files": true,
	"ls-remote": true,
	"ls-tree": true,
	"merge-base": true,
	"name-rev": true,
	"range-diff": true,
	reflog: true,
	"rev-list": true,
	"rev-parse": true,
	shortlog: true,
	show: true,
	"show-ref": true,
	status: true,
	var: true,
	version: true,
	whatchanged: true,
};

const GIT_BRANCH_WRITES: readonly string[] = [
	"-d",
	"-D",
	"-m",
	"-M",
	"-c",
	"-C",
	"--delete",
	"--move",
	"--copy",
	"-u",
	"--set-upstream-to",
	"--unset-upstream",
	"--edit-description",
	"-f",
	"--force",
];

const GIT_LISTINGS: Table<(args: readonly string[]) => boolean> = {
	branch: (args) => args.every((arg) => arg.startsWith("-") && !GIT_BRANCH_WRITES.includes(arg)),
	tag: (args) => args.length === 0 || args.some((arg) => arg === "-l" || arg === "--list"),
	remote: (args) => args.length === 0 || args[0] === "-v" || args[0] === "show" || args[0] === "get-url",
	worktree: (args) => args[0] === "list",
	stash: (args) => args[0] === "list" || args[0] === "show",
	config: (args) => args.some((arg) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(arg)),
	submodule: (args) => args[0] === "status",
	notes: (args) => args[0] === "list" || args[0] === "show",
};

const GIT_GLOBAL_VALUE_FLAGS: Table<true> = { "-C": true, "-c": true, "--git-dir": true, "--work-tree": true, "--namespace": true };

const GH_READS: Table<Table<true>> = {
	pr: { view: true, list: true, diff: true, checks: true, status: true },
	issue: { view: true, list: true, status: true },
	run: { view: true, list: true },
	repo: { view: true, list: true },
	release: { view: true, list: true },
	workflow: { view: true, list: true },
	label: { list: true },
	auth: { status: true },
	search: { code: true, commits: true, issues: true, prs: true, repos: true },
};

const GH_API_WRITE_FLAGS: readonly string[] = ["-f", "-F", "--field", "--raw-field", "--input"];

function ghApiReads(args: readonly string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (GH_API_WRITE_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) return false;
		const method = arg === "-X" || arg === "--method" ? args[i + 1] : /^(?:-X|--method=)(.+)$/.exec(arg)?.[1];
		if (method !== undefined && method.toUpperCase() !== "GET") return false;
	}
	return true;
}

function gitReads(args: readonly string[]): boolean {
	let i = 0;
	while (i < args.length) {
		const arg = args[i] ?? "";
		if (lookup(GIT_GLOBAL_VALUE_FLAGS, arg)) i += 2;
		else if (arg.startsWith("-")) i += 1;
		else break;
	}
	const sub = args[i];
	if (sub === undefined) return true;
	const rest = args.slice(i + 1);
	if (lookup(GIT_READS, sub)) return !rest.some((arg) => arg === "--output" || arg.startsWith("--output="));
	return lookup(GIT_LISTINGS, sub)?.(rest) ?? false;
}

function ghReads(args: readonly string[]): boolean {
	const [group, sub] = args;
	if (group === undefined || group === "status" || group === "--version" || group === "version") return true;
	if (group === "api") return ghApiReads(args.slice(1));
	const reads = lookup(GH_READS, group);
	return sub !== undefined && reads !== undefined && lookup(reads, sub) === true;
}

const flagged = (args: readonly string[], flags: readonly string[]): boolean =>
	args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`) || (flag.length === 2 && arg.startsWith(flag))));

const FIND_WRITES: readonly string[] = ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"];

const AST_GREP_WRITES: readonly string[] = ["-r", "--rewrite", "-U", "--update-all", "-i", "--interactive"];

const AWK_EFFECT = /\bsystem\s*\(|\|\s*"|>\s*"/;

const CONDITIONAL_READERS: Table<(args: readonly string[]) => boolean> = {
	git: gitReads,
	gh: ghReads,
	sed: (args) => !flagged(args, ["-i", "--in-place"]),
	find: (args) => !args.some((arg) => FIND_WRITES.includes(arg)),
	sort: (args) => !flagged(args, ["-o", "--output"]),
	yq: (args) => !flagged(args, ["-i", "--inplace"]),
	"ast-grep": (args) => !flagged(args, AST_GREP_WRITES),
	sg: (args) => !flagged(args, AST_GREP_WRITES),
	awk: (args) => !args.some((arg) => AWK_EFFECT.test(arg)),
	gawk: (args) => !args.some((arg) => AWK_EFFECT.test(arg)),
	env: (args) => args.every((arg) => arg.startsWith("-") || isShellEnvironmentAssignment(arg)),
	command: (args) => args[0] === "-v" || args[0] === "-V",
};

const WAITERS: Table<(args: readonly string[]) => boolean> = {
	sleep: () => true,
	gh: (args) => (args[0] === "run" && args[1] === "watch") || (args[0] === "pr" && args[1] === "checks" && args.includes("--watch")),
	tail: (args) => args.some((arg) => /^(?:-[a-zA-Z0-9]*[fF]|--follow(?:=.*)?|--retry)$/.test(arg)),
};

type Segment = { readonly words: readonly string[]; readonly text: string };

type SegmentEffect = "reads" | "waits" | "acts";

const ENDS_SEGMENT = /[\n;&|()]/;

function unquotedRedirect(raw: string): number {
	let single = false;
	let double = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (single) {
			if (ch === "'") single = false;
		} else if (double) {
			if (ch === "\\") i += 1;
			else if (ch === '"') double = false;
		} else if (ch === "\\") i += 1;
		else if (ch === "'") single = true;
		else if (ch === '"') double = true;
		else if (ch === ">") return i;
	}
	return -1;
}

const HARMLESS_TARGET = /^(?:\/dev\/null|\/dev\/stdout|\/dev\/stderr|&\d*-?)$/;

function redirectTarget(
	token: ShellToken & { kind: "word" },
	next: readonly ShellToken[],
): { readonly target: string; readonly consumed: number } | undefined {
	const at = unquotedRedirect(token.raw);
	if (at === -1) return undefined;
	const after = token.raw.slice(at).replace(/^>>?\|?/, "");
	if (after !== "") return { target: after, consumed: 0 };
	const [separator, word] = next;
	if (separator?.kind === "separator" && separator.raw.startsWith("&") && !/\s/.test(separator.raw) && word?.kind === "word") {
		return { target: `&${word.value}`, consumed: 2 };
	}
	if (separator?.kind === "separator" && /^[ \t]+$/.test(separator.raw) && word?.kind === "word")
		return { target: word.value, consumed: 2 };
	return { target: "", consumed: 0 };
}

function substitutions(raw: string): readonly string[] {
	const found: string[] = [];
	let single = false;
	let double = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (single) {
			if (ch === "'") single = false;
			continue;
		}
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === '"') {
			double = !double;
			continue;
		}
		if (ch === "'" && !double) {
			single = true;
			continue;
		}
		if (ch === "`") {
			const end = raw.indexOf("`", i + 1);
			found.push(raw.slice(i + 1, end === -1 ? raw.length : end));
			i = end === -1 ? raw.length : end;
			continue;
		}
		if (ch === "$" && raw[i + 1] === "(") {
			let depth = 0;
			let j = i + 1;
			for (; j < raw.length; j++) {
				if (raw[j] === "(") depth += 1;
				else if (raw[j] === ")") depth -= 1;
				if (depth === 0) break;
			}
			found.push(raw.slice(i + 2, j));
			i = j;
		}
	}
	return found;
}

const heredocDelimiter = (value: string): string | undefined => {
	const match = /^<<-?\s*(.*)$/.exec(value);
	if (match === null || value.startsWith("<<<")) return undefined;
	return (match[1] ?? "").replace(/^['"]|['"]$/g, "");
};

function segmentsOf(command: string): { readonly segments: readonly Segment[]; readonly writes: readonly string[] } {
	const tokens = lexShellCommand(command);
	const segments: Segment[] = [];
	const writes: string[] = [];
	let words: string[] = [];
	let raw: string[] = [];
	let heredoc: { delimiter: string; inBody: boolean; lineStart: boolean } | undefined;
	const close = () => {
		if (words.length > 0) segments.push({ words, text: raw.join(" ") });
		words = [];
		raw = [];
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === undefined) continue;
		if (heredoc?.inBody) {
			if (token.kind === "separator") heredoc.lineStart = token.raw.includes("\n");
			else if (heredoc.lineStart && token.value === heredoc.delimiter) heredoc = undefined;
			else heredoc.lineStart = false;
			continue;
		}
		if (token.kind === "separator") {
			if (heredoc !== undefined && token.raw.includes("\n")) {
				close();
				heredoc = { ...heredoc, inBody: true, lineStart: true };
				continue;
			}
			if (ENDS_SEGMENT.test(token.raw)) close();
			continue;
		}
		const delimiter = heredocDelimiter(token.value);
		if (delimiter !== undefined) {
			const next = tokens[i + 2];
			const named = delimiter !== "" ? delimiter : next?.kind === "word" ? next.value : "";
			if (delimiter === "") i += 2;
			heredoc = { delimiter: named, inBody: false, lineStart: false };
			raw.push(token.raw);
			continue;
		}
		for (const inner of substitutions(token.raw)) {
			const nested = segmentsOf(inner);
			segments.push(...nested.segments);
			writes.push(...nested.writes);
		}
		const redirect = redirectTarget(token, tokens.slice(i + 1, i + 3));
		if (redirect !== undefined) {
			raw.push(token.raw);
			if (!HARMLESS_TARGET.test(redirect.target)) writes.push(redirect.target === "" ? token.raw : redirect.target);
			i += redirect.consumed;
			continue;
		}
		if (token.value.startsWith("<")) {
			raw.push(token.raw);
			continue;
		}
		words.push(token.value);
		raw.push(token.raw);
	}
	close();
	return { segments, writes };
}

function skipWrapper(program: string, words: readonly string[]): readonly string[] {
	const valueFlags = lookup(WRAPPER_VALUE_FLAGS, program);
	let i = 0;
	while (i < words.length) {
		const word = words[i] ?? "";
		if (valueFlags !== undefined && lookup(valueFlags, word)) i += 2;
		else if (word.startsWith("-")) i += 1;
		else break;
	}
	return program === "timeout" ? words.slice(i + 1) : words.slice(i);
}

function segmentEffect(input: readonly string[]): SegmentEffect {
	let words = input;
	for (;;) {
		while (
			words.length > 0 &&
			(CONTROL_WORDS.includes(words[0] ?? "") || isShellEnvironmentAssignment(words[0] ?? "") || words[0] === "$")
		) {
			words = words.slice(1);
		}
		const [first, ...args] = words;
		if (first === undefined || lookup(LIST_ONLY_SEGMENTS, first)) return "reads";
		const program = first.slice(first.lastIndexOf("/") + 1);
		if (lookup(WRAPPERS, program)) {
			words = skipWrapper(program, args);
			continue;
		}
		if (lookup(WAITERS, program)?.(args) === true) return "waits";
		const reads = lookup(CONDITIONAL_READERS, program)?.(args) ?? lookup(READERS, program) === true;
		if (reads) return "reads";
		if (program === "env") {
			words = args.slice(args.findIndex((arg) => !arg.startsWith("-") && !isShellEnvironmentAssignment(arg)));
			continue;
		}
		if (program === "command") {
			words = args;
			continue;
		}
		return "acts";
	}
}

export function classifyShellCommand(command: string): CommandVerdict {
	const { segments, writes } = segmentsOf(command);
	const [write] = writes;
	if (write !== undefined) return { kind: "refuse", offender: `redirection to \`${write}\`` };
	const effects = segments.map((segment) => ({ effect: segmentEffect(segment.words), offender: `\`${segment.text}\`` }));
	const acting = effects.find(({ effect }) => effect === "acts");
	if (acting !== undefined) return { kind: "refuse", offender: acting.offender };
	const waiting = effects.find(({ effect }) => effect === "waits");
	return waiting === undefined ? INSPECT : { kind: "wait", offender: waiting.offender };
}

const evalInputSchema = z.object({ language: z.enum(["py", "js"]).optional(), code: z.string() }).passthrough();

const INTERNAL_WRITE = /^(?:local|agent|proc):\/\//;

const JS_PROCESS: Table<true> = {
	spawn: true,
	spawnSync: true,
	exec: true,
	execSync: true,
	execFile: true,
	execFileSync: true,
	fork: true,
};

const JS_EFFECT_CALLEES: Table<true> = { "Bun.spawn": true, "Bun.spawnSync": true, "Bun.write": true };

const JS_FILE_WRITES: Table<true> = {
	appendFile: true,
	appendFileSync: true,
	chmod: true,
	chmodSync: true,
	copyFile: true,
	copyFileSync: true,
	cp: true,
	cpSync: true,
	createWriteStream: true,
	mkdir: true,
	mkdirSync: true,
	rename: true,
	renameSync: true,
	rm: true,
	rmSync: true,
	rmdir: true,
	rmdirSync: true,
	symlink: true,
	symlinkSync: true,
	truncate: true,
	truncateSync: true,
	unlink: true,
	unlinkSync: true,
	writeFile: true,
	writeFileSync: true,
};

const PY_PATH_WRITES: Table<true> = {
	write_text: true,
	write_bytes: true,
	unlink: true,
	rmdir: true,
	mkdir: true,
	touch: true,
	rename: true,
	symlink_to: true,
	hardlink_to: true,
	chmod: true,
};

const PY_OS_EFFECTS: Table<true> = {
	system: true,
	popen: true,
	remove: true,
	unlink: true,
	rmdir: true,
	removedirs: true,
	mkdir: true,
	makedirs: true,
	rename: true,
	renames: true,
	replace: true,
	chmod: true,
	symlink: true,
	link: true,
	truncate: true,
};

const EVAL_WAITS: Table<true> = {
	"time.sleep": true,
	"asyncio.sleep": true,
	"Bun.sleep": true,
	"Bun.sleepSync": true,
	setTimeout: true,
	"tool.wait": true,
};

type Call = { readonly callee: string; readonly rawCallee: string; readonly args: string; readonly text: string };

const ALLOWED_COMPLETION_ROLES: Table<true> = {
	"@smol": true,
	"@tiny": true,
	"@task-free": true,
	"@task-low": true,
	"@task-mid": true,
};

const COLON_COLLIDING_TASK_ROLE = /^@task:(low|mid|high|free|readonly)(?::.*)?$/i;

const USER_TAGGED_MODEL = /^m\d+$/;

function checkCompletionModelLiteral(raw: string, offender: string): CommandVerdict {
	const trimmed = raw.trim();
	const collision = COLON_COLLIDING_TASK_ROLE.exec(trimmed);
	if (collision !== null) {
		return {
			kind: "completion_model",
			offender,
			rejection: { kind: "colon_collision", requested: trimmed, tier: (collision[1] ?? "").toLowerCase() },
		};
	}
	if (trimmed === "smol" || USER_TAGGED_MODEL.test(trimmed)) return INSPECT;
	if (trimmed.startsWith("@") && !trimmed.includes(",")) {
		const { base } = splitThinkingSuffix(trimmed, -1, MAX_THINKING_SUFFIX_OPTIONS);
		if (lookup(ALLOWED_COMPLETION_ROLES, base) === true) return INSPECT;
	}
	return { kind: "completion_model", offender, rejection: { kind: "disallowed_model", requested: trimmed } };
}

type ParsedModelArg =
	| { readonly kind: "omitted" }
	| { readonly kind: "dynamic"; readonly expression: string }
	| { readonly kind: "literal"; readonly value: string };

function completionVerdictFor(offender: string, parsed: ParsedModelArg): CommandVerdict {
	switch (parsed.kind) {
		case "omitted":
			return { kind: "completion_model", offender, rejection: { kind: "omitted" } };
		case "dynamic":
			return { kind: "completion_model", offender, rejection: { kind: "dynamic", expression: parsed.expression } };
		case "literal":
			return checkCompletionModelLiteral(parsed.value, offender);
		default: {
			const unreachable: never = parsed;
			return unreachable;
		}
	}
}

function unwrapJsNode(node: Node): Node {
	let current = node;
	for (;;) {
		if (
			current.type === "ParenthesizedExpression" ||
			current.type === "TSAsExpression" ||
			current.type === "TSSatisfiesExpression" ||
			current.type === "TSNonNullExpression" ||
			current.type === "TSTypeAssertion"
		) {
			current = current.expression;
			continue;
		}
		return current;
	}
}

function jsStaticString(node: Node): string | undefined {
	const unwrapped = unwrapJsNode(node);
	if (unwrapped.type === "StringLiteral") return unwrapped.value;
	if (unwrapped.type === "TemplateLiteral" && unwrapped.expressions.length === 0) {
		return unwrapped.quasis[0]?.value.cooked ?? undefined;
	}
	return undefined;
}

function isJsCompletionCallee(node: Node): boolean {
	const unwrapped = unwrapJsNode(node);
	if (unwrapped.type === "Identifier") return unwrapped.name === "completion";
	if (unwrapped.type === "MemberExpression" || unwrapped.type === "OptionalMemberExpression") {
		const obj = unwrapJsNode(unwrapped.object);
		if (obj.type !== "Identifier" || obj.name !== "globalThis") return false;
		if (!unwrapped.computed) return unwrapped.property.type === "Identifier" && unwrapped.property.name === "completion";
		return jsStaticString(unwrapped.property) === "completion";
	}
	return false;
}

function jsSlice(source: string, node: Node): string {
	if (typeof node.start === "number" && typeof node.end === "number") {
		return source.slice(node.start, node.end).trim().slice(0, 80);
	}
	return "<expression>";
}

function jsPropertyKeyName(key: Expression | Node, computed: boolean): string | undefined {
	if (!computed && key.type === "Identifier") return key.name;
	return jsStaticString(key);
}

function jsCompletionModelArg(source: string, args: readonly (Expression | SpreadElement | Node)[]): ParsedModelArg {
	if (args.length === 0) return { kind: "omitted" };
	if (args[0]?.type === "SpreadElement") return { kind: "dynamic", expression: jsSlice(source, args[0]) };
	if (args.length < 2) return { kind: "omitted" };
	const second = args[1];
	if (second === undefined) return { kind: "omitted" };
	if (second.type === "SpreadElement") return { kind: "dynamic", expression: jsSlice(source, second) };
	const opts = unwrapJsNode(second);
	if (opts.type === "NullLiteral" || (opts.type === "Identifier" && opts.name === "undefined")) return { kind: "omitted" };
	if (opts.type !== "ObjectExpression") return { kind: "dynamic", expression: jsSlice(source, second) };

	let state: ParsedModelArg = { kind: "omitted" };
	for (const prop of opts.properties) {
		if (prop.type === "SpreadElement") {
			state = { kind: "dynamic", expression: jsSlice(source, prop) };
			continue;
		}
		if (prop.type === "ObjectMethod") {
			const keyName = jsPropertyKeyName(prop.key, prop.computed);
			if (keyName === "model" || (prop.computed && keyName === undefined)) {
				state = { kind: "dynamic", expression: jsSlice(source, prop) };
			}
			continue;
		}
		if (prop.type === "ObjectProperty") {
			const keyName = jsPropertyKeyName(prop.key, prop.computed);
			if (prop.computed && keyName === undefined) {
				state = { kind: "dynamic", expression: jsSlice(source, prop) };
				continue;
			}
			if (keyName !== "model") continue;
			const value = unwrapJsNode(prop.value);
			if (value.type === "NullLiteral" || (value.type === "Identifier" && value.name === "undefined")) {
				state = { kind: "omitted" };
				continue;
			}
			const str = jsStaticString(value);
			state = str !== undefined ? { kind: "literal", value: str } : { kind: "dynamic", expression: jsSlice(source, prop.value) };
		}
	}
	return state;
}

function checkJsCompletionCall(call: Call): CommandVerdict | undefined {
	if (!call.callee.includes("completion")) return undefined;
	const offender = `\`${call.text.slice(0, 120)}\``;
	let parsed: Node;
	try {
		parsed = parseExpression(call.text, { plugins: ["typescript"], allowAwaitOutsideFunction: true });
	} catch {
		if (call.callee === "completion" || call.callee === "globalThis.completion") {
			return completionVerdictFor(offender, { kind: "dynamic", expression: call.args.trim().slice(0, 80) || "<unparsed>" });
		}
		return undefined;
	}
	const expr = unwrapJsNode(parsed);
	if (expr.type !== "CallExpression" && expr.type !== "OptionalCallExpression") return undefined;
	if (!isJsCompletionCallee(expr.callee)) return undefined;
	return completionVerdictFor(offender, jsCompletionModelArg(call.text, expr.arguments));
}

function matchPyStringToken(
	source: string,
	index: number,
): { readonly end: number; readonly prefix: string; readonly quote: string; readonly body: string } | undefined {
	const head = /^([rRbBfFuU]{0,2})('''|"""|'|")/.exec(source.slice(index));
	if (head === null) return undefined;
	const prefix = head[1] ?? "";
	const quote = head[2] ?? "";
	const raw = prefix.toLowerCase().includes("r");
	const bodyStart = index + prefix.length + quote.length;
	let i = bodyStart;
	while (i < source.length) {
		if (!raw && source[i] === "\\") {
			i += 2;
			continue;
		}
		if (source.startsWith(quote, i)) {
			return { end: i + quote.length, prefix, quote, body: source.slice(bodyStart, i) };
		}
		i += 1;
	}
	return undefined;
}

function skipPyWsAndComments(source: string, index: number): number {
	let i = index;
	while (i < source.length) {
		const ch = source[i] ?? "";
		if (/\s/.test(ch)) {
			i += 1;
		} else if (ch === "\\" && (source[i + 1] === "\n" || (source[i + 1] === "\r" && source[i + 2] === "\n"))) {
			i += source[i + 1] === "\r" ? 3 : 2;
		} else if (ch === "#") {
			const nl = source.indexOf("\n", i);
			i = nl === -1 ? source.length : nl + 1;
		} else {
			break;
		}
	}
	return i;
}

function trimPyExpr(source: string): string {
	const start = skipPyWsAndComments(source, 0);
	let end = source.length;
	let i = start;
	let lastCodeEnd = start;
	while (i < end) {
		const str = matchPyStringToken(source, i);
		if (str !== undefined) {
			i = str.end;
			lastCodeEnd = i;
			continue;
		}
		const ch = source[i] ?? "";
		if (ch === "#") {
			const nl = source.indexOf("\n", i);
			i = nl === -1 ? end : nl + 1;
			continue;
		}
		if (/\s/.test(ch)) {
			i += 1;
			continue;
		}
		i += 1;
		lastCodeEnd = i;
	}
	end = lastCodeEnd;
	return source.slice(start, end);
}

function unwrapPyParens(expr: string): string {
	let current = trimPyExpr(expr);
	for (;;) {
		if (!current.startsWith("(") || !current.endsWith(")")) return current;
		let depth = 0;
		let wrapsWhole = true;
		let i = 0;
		while (i < current.length) {
			const str = matchPyStringToken(current, i);
			if (str !== undefined) {
				i = str.end;
				continue;
			}
			const ch = current[i] ?? "";
			if (ch === "#") {
				const nl = current.indexOf("\n", i);
				i = nl === -1 ? current.length : nl + 1;
				continue;
			}
			if (ch === "(" || ch === "[" || ch === "{") depth += 1;
			else if (ch === ")" || ch === "]" || ch === "}") {
				depth -= 1;
				if (depth === 0 && i < current.length - 1) {
					wrapsWhole = false;
					break;
				}
			}
			i += 1;
		}
		if (!wrapsWhole || depth !== 0) return current;
		current = trimPyExpr(current.slice(1, -1));
	}
}

function unescapePyString(body: string): string | undefined {
	let out = "";
	for (let i = 0; i < body.length; i++) {
		const ch = body[i] ?? "";
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const next = body[i + 1];
		if (next === undefined) return undefined;
		i += 1;
		if (next === "\n") continue;
		if (next === "\r" && body[i + 1] === "\n") {
			i += 1;
			continue;
		}
		if (next === "\\" || next === "'" || next === '"') out += next;
		else if (next === "n") out += "\n";
		else if (next === "r") out += "\r";
		else if (next === "t") out += "\t";
		else if (next === "x") {
			const hex = body.slice(i + 1, i + 3);
			if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
			out += String.fromCharCode(Number.parseInt(hex, 16));
			i += 2;
		} else if (next === "u") {
			const hex = body.slice(i + 1, i + 5);
			if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
			out += String.fromCharCode(Number.parseInt(hex, 16));
			i += 4;
		} else {
			out += `\\${next}`;
		}
	}
	return out;
}

function parsePyStringLiteral(expr: string): string | undefined {
	const unwrapped = unwrapPyParens(expr);
	const token = matchPyStringToken(unwrapped, 0);
	if (token === undefined || token.end !== unwrapped.length) return undefined;
	const lowerPrefix = token.prefix.toLowerCase();
	if (lowerPrefix.includes("f") || lowerPrefix.includes("b")) return undefined;
	return lowerPrefix.includes("r") ? token.body : unescapePyString(token.body);
}

function splitPyTopLevelArgs(args: string): readonly string[] {
	const items: string[] = [];
	let start = 0;
	let depth = 0;
	let i = 0;
	while (i < args.length) {
		const str = matchPyStringToken(args, i);
		if (str !== undefined) {
			i = str.end;
			continue;
		}
		const ch = args[i] ?? "";
		if (ch === "#") {
			const nl = args.indexOf("\n", i);
			i = nl === -1 ? args.length : nl + 1;
			continue;
		}
		if (ch === "(" || ch === "[" || ch === "{") depth += 1;
		else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
		else if (ch === "," && depth === 0) {
			items.push(args.slice(start, i));
			start = i + 1;
		}
		i += 1;
	}
	items.push(args.slice(start));
	return items.map(trimPyExpr).filter((item) => item !== "");
}

function splitPyKeywordArg(arg: string): { readonly name: string; readonly value: string } | undefined {
	let depth = 0;
	let i = 0;
	while (i < arg.length) {
		const str = matchPyStringToken(arg, i);
		if (str !== undefined) {
			i = str.end;
			continue;
		}
		const ch = arg[i] ?? "";
		if (ch === "#") {
			const nl = arg.indexOf("\n", i);
			i = nl === -1 ? arg.length : nl + 1;
			continue;
		}
		if (ch === "(" || ch === "[" || ch === "{") depth += 1;
		else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
		else if (ch === "=" && depth === 0) {
			const prev = arg[i - 1] ?? "";
			const next = arg[i + 1] ?? "";
			if (next === "=" || prev === "!" || prev === "<" || prev === ">" || prev === ":") {
				i += next === "=" ? 2 : 1;
				continue;
			}
			const lhs = trimPyExpr(arg.slice(0, i)).normalize("NFKC");
			if (!/^[A-Za-z_]\w*$/.test(lhs)) return undefined;
			return { name: lhs, value: trimPyExpr(arg.slice(i + 1)) };
		}
		i += 1;
	}
	return undefined;
}

function checkPyCompletionCall(call: Call): CommandVerdict | undefined {
	if (pythonCallee(call.rawCallee) !== "completion") return undefined;
	const offender = `\`${call.text.slice(0, 120)}\``;
	const args = splitPyTopLevelArgs(call.args);
	let kwargsUnpack: string | undefined;
	const modelValues: string[] = [];
	for (const arg of args) {
		if (arg.startsWith("**")) {
			kwargsUnpack = arg.slice(0, 80);
			continue;
		}
		const kw = splitPyKeywordArg(arg);
		if (kw?.name === "model") modelValues.push(kw.value);
	}
	if (modelValues.length === 0) {
		return completionVerdictFor(offender, kwargsUnpack !== undefined ? { kind: "dynamic", expression: kwargsUnpack } : { kind: "omitted" });
	}
	if (modelValues.length > 1) {
		return completionVerdictFor(offender, { kind: "dynamic", expression: modelValues.join(", ").slice(0, 80) });
	}
	const rhs = modelValues[0] ?? "";
	if (unwrapPyParens(rhs) === "None") return completionVerdictFor(offender, { kind: "omitted" });
	const str = parsePyStringLiteral(rhs);
	return completionVerdictFor(
		offender,
		str !== undefined ? { kind: "literal", value: str } : { kind: "dynamic", expression: rhs.slice(0, 80) },
	);
}

const literal = (source: string): string | undefined => {
	const trimmed = source.trim();
	const match = /^(?:[rRuU]?)(['"`])([\s\S]*)\1$/.exec(trimmed);
	if (match === null) return undefined;
	const body = match[2] ?? "";
	if (match[1] === "`" && body.includes("${")) return undefined;
	return body;
};

const firstArgument = (args: string): string => {
	let depth = 0;
	let quote = "";
	for (let i = 0; i < args.length; i++) {
		const ch = args[i] ?? "";
		if (quote !== "") {
			if (ch === "\\") i += 1;
			else if (ch === quote) quote = "";
		} else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
		else if ("([{".includes(ch)) depth += 1;
		else if (")]}".includes(ch)) depth -= 1;
		else if (ch === "," && depth === 0) return args.slice(0, i);
	}
	return args;
};

async function callsIn(language: "py" | "js", code: string): Promise<readonly Call[]> {
	const result = await astMatch({
		source: code,
		lang: language === "py" ? "python" : "typescript",
		patterns: ["$CALLEE($$$ARGS)"],
		includeMeta: true,
		limit: Number.MAX_SAFE_INTEGER,
	});
	return result.matches.map((match) => {
		const rawCallee = match.metaVariables?.CALLEE ?? "";
		const callee = rawCallee.replace(/\s/g, "");
		const calleeAt = rawCallee === "" ? -1 : match.text.indexOf(rawCallee);
		const openParen = match.text.indexOf("(", calleeAt === -1 ? 0 : calleeAt + rawCallee.length);
		const args = openParen === -1 ? "" : match.text.slice(openParen + 1, match.text.lastIndexOf(")"));
		return { callee, rawCallee, args, text: match.text };
	});
}

const SHELL_TAGS: Table<true> = { sh: true, $: true, "Bun.$": true };

async function taggedShells(code: string): Promise<readonly string[]> {
	const result = await astMatch({
		source: code,
		lang: "typescript",
		patterns: ["$TAG`$$$`"],
		includeMeta: true,
		limit: Number.MAX_SAFE_INTEGER,
	});
	return result.matches
		.filter((match) => lookup(SHELL_TAGS, (match.metaVariables?.TAG ?? "").replace(/\s/g, "")))
		.map((match) => match.text);
}

function shellArgument(call: Call): CommandVerdict {
	const command = literal(firstArgument(call.args));
	if (command === undefined)
		return { kind: "refuse", offender: `\`${call.text.slice(0, 120)}\` (a shell command that is not a plain string literal)` };
	return classifyShellCommand(command);
}

function preludeWrite(call: Call): CommandVerdict {
	const path = literal(firstArgument(call.args));
	return path !== undefined && INTERNAL_WRITE.test(path) ? INSPECT : { kind: "refuse", offender: `\`${call.text.slice(0, 120)}\`` };
}

function jsCall(call: Call): CommandVerdict {
	const completion = checkJsCompletionCall(call);
	if (completion !== undefined) return completion;
	if (call.callee === "sh") return shellArgument(call);
	if (call.callee === "write") return preludeWrite(call);
	if (lookup(EVAL_WAITS, call.callee)) return { kind: "wait", offender: `\`${call.text.slice(0, 120)}\`` };
	const parts = call.callee.split(".");
	const name = parts.at(-1) ?? "";
	const effect =
		lookup(JS_EFFECT_CALLEES, call.callee) === true ||
		(parts.length === 1 && lookup(JS_PROCESS, name) === true) ||
		(parts.length > 1 && /child_process|childProcess|^cp$/.test(parts[0] ?? "")) ||
		(lookup(JS_FILE_WRITES, name) === true && (parts.length === 1 || /^(?:fs|fsp|promises|fsPromises)$/.test(parts.at(-2) ?? "")));
	return effect ? { kind: "refuse", offender: `\`${call.text.slice(0, 120)}\`` } : INSPECT;
}

const PY_OPEN_WRITE = /,\s*(?:mode\s*=\s*)?[rRbBuU]?['"][^'"]*[wax+]/;

function pyCall(call: Call): CommandVerdict {
	const completion = checkPyCompletionCall(call);
	if (completion !== undefined) return completion;
	if (call.callee === "sh") return shellArgument(call);
	if (call.callee === "write") return preludeWrite(call);
	if (lookup(EVAL_WAITS, call.callee)) return { kind: "wait", offender: `\`${call.text.slice(0, 120)}\`` };
	const parts = call.callee.split(".");
	const name = parts.at(-1) ?? "";
	const effect =
		parts[0] === "subprocess" ||
		parts[0] === "shutil" ||
		(parts[0] === "os" &&
			parts.length === 2 &&
			(lookup(PY_OS_EFFECTS, name) === true || name.startsWith("exec") || name.startsWith("spawn"))) ||
		((call.callee === "open" || call.callee === "io.open") && PY_OPEN_WRITE.test(call.args)) ||
		(parts.length > 1 && lookup(PY_PATH_WRITES, name) === true);
	return effect ? { kind: "refuse", offender: `\`${call.text.slice(0, 120)}\`` } : INSPECT;
}

const PY_SHELL_LINE = /^\s*(?:[A-Za-z_][\w.]*\s*=\s*)?!(.*)$/;

const PY_EFFECT_MAGIC = /^\s*%(?:pip|run|conda)\b/;

const JS_EFFECT_MAGIC = /^\s*%(?:bun|npm|pip)\b/;

function pythonMagics(code: string): CommandVerdict | undefined {
	const lines = code.split(/\r?\n/);
	const head = lines.find((line) => line.trim() !== "")?.trim() ?? "";
	if (/^%%(?:bash|sh|script|system)\b/.test(head)) {
		const body = lines.slice(lines.findIndex((line) => line.trim() !== "") + 1).join("\n");
		return classifyShellCommand(body);
	}
	if (/^%%writefile\b/.test(head)) return { kind: "refuse", offender: `\`${head}\`` };
	for (const line of lines) {
		if (PY_EFFECT_MAGIC.test(line)) return { kind: "refuse", offender: `\`${line.trim()}\`` };
		const shell = PY_SHELL_LINE.exec(line)?.[1];
		if (shell === undefined) continue;
		const verdict = classifyShellCommand(shell);
		if (verdict.kind !== "inspect") return verdict;
	}
	return undefined;
}

export async function classifyEvalCell(input: unknown): Promise<CommandVerdict> {
	const parsed = evalInputSchema.safeParse(input);
	if (!parsed.success) return INSPECT;
	const language = parsed.data.language ?? "py";
	const code = parsed.data.code;
	if (language === "py") {
		const magic = pythonMagics(code);
		if (magic !== undefined) return magic;
		const pyCode = normalizePython(code).code;
		return (await callsIn("py", pyCode)).map(pyCall).find((verdict) => verdict.kind !== "inspect") ?? INSPECT;
	}
	const magic = code.split(/\r?\n/).find((line) => JS_EFFECT_MAGIC.test(line));
	if (magic !== undefined) return { kind: "refuse", offender: `\`${magic.trim()}\`` };
	const jsCode = code
		.split(/\r?\n/)
		.map((line) => (/^\s*%/.test(line) ? "" : line))
		.join("\n");
	for (const tagged of await taggedShells(jsCode)) {
		const body = literal(tagged.slice(tagged.indexOf("`")));
		const verdict: CommandVerdict =
			body === undefined
				? { kind: "refuse", offender: `\`${tagged.slice(0, 120)}\` (a shell command with interpolated values)` }
				: classifyShellCommand(body);
		if (verdict.kind !== "inspect") return verdict;
	}
	return (await callsIn("js", jsCode)).map(jsCall).find((verdict) => verdict.kind !== "inspect") ?? INSPECT;
}

const ASSIGN_LINE = /^[ \t]*[A-Za-z_][A-Za-z_0-9.[\], ]*?\s*=\s*(.+)$/;

const LINE_MAGIC = /^%\s*([A-Za-z_][A-Za-z_0-9]*)(?:\s+(.*))?$/;

const CELL_MAGIC = /^%%\s*([A-Za-z_][A-Za-z_0-9]*)/;

const CODE_LINE_MAGICS: Readonly<Record<string, true>> = { time: true, timeit: true };

const BODY_CELL_MAGICS: Readonly<Record<string, true>> = { capture: true, timeit: true };

type Quote = { readonly mark: string; readonly triple: boolean; readonly raw: boolean };

function scanQuotes(line: string, open: Quote | null): Quote | null {
	let quote = open;
	let i = 0;
	while (i < line.length) {
		const ch = line[i];
		if (quote !== null) {
			if (!quote.raw && ch === "\\") {
				i += 2;
			} else if (quote.triple ? line.startsWith(quote.mark.repeat(3), i) : ch === quote.mark) {
				i += quote.triple ? 3 : 1;
				quote = null;
			} else {
				i += 1;
			}
			continue;
		}
		if (ch === "#") return null;
		const start = /^([rRbBfFuU]{0,3})('''|"""|'|")/.exec(line.slice(i));
		const opener = start?.[2];
		if (start && opener) {
			quote = { mark: opener.charAt(0), triple: opener.length === 3, raw: (start[1] ?? "").toLowerCase().includes("r") };
			i += start[0].length;
			continue;
		}
		i += 1;
	}
	return quote;
}

export type PythonCell = { readonly code: string; readonly loads: readonly string[] };

// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the line boundaries of Python's str.splitlines, which the host's transform_cell splits on
const PYTHON_LINE_BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;

const COMMENT_PREAMBLE = /^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)*/;

function stripCommentPreamble(source: string): string {
	let end = COMMENT_PREAMBLE.exec(source)?.[0].length ?? 0;
	const lineStart = source.lastIndexOf("\n", end - 1) + 1;
	if (source.slice(lineStart, end).trim() === "") end = lineStart;
	const preamble = source.slice(0, end);
	if (!preamble.includes("//") && !preamble.includes("/*")) return source;
	return "\n".repeat(preamble.split("\n").length - 1) + source.slice(end);
}

export function normalizePython(cell: string): PythonCell {
	const source = stripCommentPreamble(cell);
	if (!source.includes("%") && !source.includes("!")) return { code: source, loads: [] };
	const lines = source.split(PYTHON_LINE_BREAK);
	const kept = [...lines];
	const loads: string[] = [];
	let quote: Quote | null = null;
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		if (quote === null) {
			const stripped = line.trimStart();
			const command = stripped.startsWith("%") || stripped.startsWith("!");
			const rhs = command ? "" : (ASSIGN_LINE.exec(line)?.[1]?.trim() ?? "");
			if (command || rhs.startsWith("%") || rhs.startsWith("!")) {
				if (stripped.startsWith("%%")) {
					if (!BODY_CELL_MAGICS[CELL_MAGIC.exec(stripped)?.[1] ?? ""]) {
						kept.fill("", i);
						break;
					}
					kept[i] = "";
					i += 1;
					continue;
				}
				let end = i + 1;
				if (command) while (end < lines.length && lines[end - 1]?.endsWith("\\")) end += 1;
				const folded = command
					? lines
							.slice(i, end)
							.map((part, k) => (k < end - i - 1 ? part.slice(0, -1) : part))
							.join("")
					: rhs;
				const head = LINE_MAGIC.exec(folded.trimStart());
				const name = head?.[1] ?? "";
				const args = (head?.[2] ?? "").trimEnd();
				if (name === "load") loads.push(args);
				kept.fill("", i, end);
				if (CODE_LINE_MAGICS[name]) kept[i] = `${/^[ \t]*/.exec(line)?.[0] ?? ""}${args}`;
				i = end;
				continue;
			}
		}
		quote = scanQuotes(line, quote);
		i += 1;
	}
	return { code: kept.join("\n"), loads };
}

const WRAPPED_NAME = /(?<![\w)\]])\(([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\)/g;

export function pythonCallee(text: string): string {
	let callee = text
		.normalize("NFKC")
		.replace(/#[^\n]*/g, "")
		.replace(/\\\r?\n|\s/g, "");
	let unwrapped = callee.replace(WRAPPED_NAME, "$1");
	while (unwrapped !== callee) {
		callee = unwrapped;
		unwrapped = callee.replace(WRAPPED_NAME, "$1");
	}
	return callee;
}

import * as path from "node:path";
import type { Journal, Phase, Row } from "./journal.ts";

const VALUE_SHOWN = 160;
const RESULT_SHOWN = 20_000;

const oneLine = (text: string): string => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > VALUE_SHOWN ? `${flat.slice(0, VALUE_SHOWN)}…` : flat;
};

export const callLabel = (row: Row): string => (row.call.kind === "sh" ? `sh \`${oneLine(row.call.command)}\`` : row.call.role);

function rowLine(row: Row, phase: Phase): string {
	const head = `#${row.n} ${callLabel(row)}${row.session === undefined ? "" : ` (history://${row.session})`}`;
	switch (row.known?.kind) {
		case "value":
			return `${head}: ${oneLine(JSON.stringify(row.known.value))}`;
		case "error":
			return `${head}: FAILED: ${oneLine(row.known.error)}`;
		case undefined:
			return `${head}: ${phase.kind === "running" ? "running" : "cut off; it runs again when the flow continues"}`;
		default: {
			const unreachable: never = row.known;
			return unreachable;
		}
	}
}

function headline(phase: Phase, file: string): string[] {
	switch (phase.kind) {
		case "running":
			return ["flow running"];
		case "stopped":
			return [`flow stopped: ${phase.reason}`, 'Finished calls are kept; `flow` with op "continue" and no `path` goes on with it.'];
		case "threw":
			return [
				`flow THREW: ${phase.error}`,
				`Finished calls are kept. Call \`flow\` with op "continue" to run the failed calls again, or edit ${file} and pass it as \`path\` with "continue"; calls the edit leaves as they were keep their results.`,
			];
		case "done": {
			const value = JSON.stringify(phase.value, null, 1);
			return [
				"flow finished; it returned:",
				value.length > RESULT_SHOWN
					? `${value.slice(0, RESULT_SHOWN)}…\n(${value.length} characters; the last line of log.jsonl holds all of it)`
					: value,
			];
		}
		default: {
			const unreachable: never = phase;
			return unreachable;
		}
	}
}

export function report(journal: Journal): string {
	const { phase, rows } = journal.state;
	const lines = [...rows.values()].sort((a, b) => a.n - b.n).map((row) => rowLine(row, phase));
	return [
		...headline(phase, path.join(journal.dir, "flow.ts")),
		"",
		`calls: ${lines.length === 0 ? "none yet" : ""}`.trimEnd(),
		...lines,
		"",
		`files: ${journal.dir} (flow.ts, log.jsonl with every full result)`,
	].join("\n");
}

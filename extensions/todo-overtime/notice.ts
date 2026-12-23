import type { TodoOvertime, TodoSpan } from "../../omomp-shared/todo-overtime.ts";
import { ORCHESTRATOR_AGENT, SWARM_MESSAGE_TOOL } from "../_shared/orchestrator.ts";

export type OvertimeNotice = {
	readonly overtime: TodoOvertime;
	readonly agentName: string;
	readonly sessionFile: string | null;
};

const sqlText = (value: string): string => `'${value.replaceAll("'", "''")}'`;

export function spanQuery(spans: readonly TodoSpan[]): string {
	const values = spans.map(({ start, end }) => `(${sqlText(start)}, ${end === null ? "NULL" : sqlText(end)})`).join(", ");
	return [
		`WITH s(a, z) AS (VALUES ${values}),`,
		"m AS (SELECT entry, min(seq) lo, max(seq) hi, list(result_entry) results FROM src.events GROUP BY entry),",
		"r AS (SELECT (SELECT min(lo) FROM m WHERE entry = a OR list_contains(results, a)) lo,",
		"CASE WHEN z IS NULL THEN 9e15 ELSE (SELECT max(hi) FROM m WHERE entry = z OR list_contains(results, z)) END hi FROM s)",
		"SELECT strftime(t::TIMESTAMP, '%H:%M:%S') utc, kind, tool,",
		"CASE WHEN kind IN ('call', 'dispatch') AND result_entry IS NULL THEN 'running' ELSE status END status,",
		"round(CASE WHEN kind IN ('call', 'dispatch') AND result_entry IS NULL THEN epoch_ms(now()) / 1000 - epoch(t::TIMESTAMP) ELSE dur_ms / 1000 END) sec,",
		"left(coalesce(nullif(text, ''), CAST(json_extract(data, '$.args') AS VARCHAR)), 160) what",
		"FROM src.events WHERE kind NOT IN ('thinking', 'marker', 'developer')",
		"AND EXISTS (SELECT 1 FROM r WHERE seq BETWEEN lo AND hi) ORDER BY seq",
	].join(" ");
}

function choices(agentId: string, agentName: string): string {
	if (agentName === ORCHESTRATOR_AGENT) {
		return `Then decide: send ${SWARM_MESSAGE_TOOL} to ${agentId} with kind "check_in" (name the slow child or step it should look at), "wrap_up" (hand back what is verified) or "stop"; or do nothing when it is making progress. This notice needs no reply.`;
	}
	return `Then decide: correct it with write agent://${agentId}, stop it with write proc://${agentId}/kill, or do nothing when it is making progress. This notice needs no reply.`;
}

export function overtimeNotice({ overtime, agentName, sessionFile }: OvertimeNotice, canQuery: boolean): string {
	const { agentId, phase, title, estimatedMinutes, elapsedMs, notice, overrun, spans } = overtime;
	const spent = Math.max(1, Math.round(elapsedMs / 60_000));
	const look =
		canQuery && sessionFile !== null && spans.length > 0
			? `See what it did on this item: session_query(${JSON.stringify({ sids: [sessionFile], query: spanQuery(spans) })})`
			: `See what it did: read history://${agentId}`;
	return [
		`Overtime monitor: subagent ${agentId} (${agentName}) is past the estimate of its todo item ${JSON.stringify(title)} (phase ${JSON.stringify(phase)}).`,
		`Estimated ${estimatedMinutes} min, spent ${spent} min; notice #${notice} for this item, ${overrun} item(s) overrun in a row. It is still running and has been told to find the cause.`,
		look,
		`Its plan and progress: read todo://${agentId}`,
		choices(agentId, agentName),
	].join("\n");
}

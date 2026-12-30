import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { WrappedLinks, WrappedSession, WrappedStats } from "../shared/wrapped";

type Row = Record<string, string | number | null>;

export type WrappedTally = {
	year: number;
	zone: string;
	upTo: number;
	upToId: string;
	conversations: [id: string, commands: number, turns: [turn: string | null, inYear: number][]][];
};

export type WrappedSnapshot = { stats: WrappedStats | null; tally: WrappedTally | null };

export function parseStoredTime(value: unknown): Date | null {
	const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?/.exec(String(value ?? ""));
	if (!match) return null;
	const [, date, time, fraction = "", zone = "Z"] = match;
	const offset = zone === "Z" ? "Z" : zone.replace(/^([+-]\d{2}):?(\d{2})$/, "$1:$2");
	const parsed = new Date(`${date}T${time}${fraction.slice(0, 4)}${offset}`);
	return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** The migration that began counting how often an agent stopped to ask. */
const QUESTION_COUNT_MIGRATION = 20261029072736970n;

const two = (value: number) => String(value).padStart(2, "0");
const isoDay = (date: Date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
const dayNumber = (date: Date) => Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
const isoOfDayNumber = (day: number) => new Date(day * 86_400_000).toISOString().slice(0, 10);
const num = (value: unknown) => Number(value) || 0;
const sum = <T>(items: Iterable<T>, of: (item: T) => number) => {
	let total = 0;
	for (const item of items) total += of(item);
	return total;
};

/** Reads one year of local activity as numbers, plus the links that match it to other machines: no prompts, titles, names or paths. Null stats when there were no sessions. */
export function readWrappedSnapshot(file: string, year: number, previous: WrappedTally | null = null): WrappedSnapshot {
	const db = new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
	try {
		// One read transaction, so every number comes from the same moment.
		db.exec("begin");
		return collect(db, year, previous);
	} finally {
		db.close();
	}
}

// Command rows are too wide to rescan on every open, so only rows past the last read, and conversations whose count changed, are read again.
function tallyCommands(db: DatabaseSync, year: number, range: string[], previous: WrappedTally | null): WrappedTally {
	const all = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).all(...args) as Row[];
	const get = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).get(...args) as Row | undefined;
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const upTo = num(get("select max(rowid) r from conversation_activities")?.r);
	const idAt = (rowid: number) => String(get("select id from conversation_activities where rowid = ?", rowid)?.id ?? "");
	const base = previous && previous.year === year && previous.zone === zone && previous.upTo <= upTo && previous.upTo > 0 && idAt(previous.upTo) === previous.upToId ? previous : null;
	const conversations = new Map<string, { commands: number; turns: Map<string | null, number> }>();
	const add = (id: string, commands: number, turn: string | null, inYear: number) => {
		const entry = conversations.get(id) ?? { commands: 0, turns: new Map<string | null, number>() };
		entry.commands += commands;
		if (inYear > 0) entry.turns.set(turn, (entry.turns.get(turn) ?? 0) + inYear);
		conversations.set(id, entry);
	};
	const inYear = "sum(created_at >= ? and created_at < ? and in_year(created_at))";
	if (base) {
		const counted = new Map(all("select conversation_id c, count(*) n from conversation_activities where kind = 'command' and +rowid <= ? group by 1", base.upTo).map((row) => [String(row.c), num(row.n)]));
		for (const [id, commands, turns] of base.conversations) {
			if (counted.get(id) !== commands) continue;
			counted.delete(id);
			for (const [turn, n] of turns) add(id, 0, turn, n);
			add(id, commands, null, 0);
		}
		for (const id of counted.keys()) {
			for (const row of all(`select turn_id t, count(*) n, ${inYear} y from conversation_activities where conversation_id = ? and kind = 'command' and rowid <= ? group by 1`, ...range, id, base.upTo)) {
				add(id, num(row.n), row.t === null ? null : String(row.t), num(row.y));
			}
		}
	}
	for (const row of all(`select conversation_id c, turn_id t, count(*) n, ${inYear} y from conversation_activities where rowid > ? and rowid <= ? and kind = 'command' group by 1, 2`, ...range, base?.upTo ?? 0, upTo)) {
		add(String(row.c), num(row.n), row.t === null ? null : String(row.t), num(row.y));
	}
	return {
		year,
		zone,
		upTo,
		upToId: upTo ? idAt(upTo) : "",
		conversations: [...conversations].map(([id, entry]) => [id, entry.commands, [...entry.turns]]),
	};
}

function collect(db: DatabaseSync, year: number, previous: WrappedTally | null): WrappedSnapshot {
	const all = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).all(...args) as Row[];
	const columns = (table: string) => new Set(all(`select name from pragma_table_info('${table}')`).map((row) => String(row.name)));
	const range = [`${year - 1}-12-31`, `${year + 1}-01-02`];
	const inYear = (date: Date | null): date is Date => date !== null && date.getFullYear() === year;

	const sessionColumns = columns("sessions");
	const start = new Date(year, 0, 1).getTime();
	const end = new Date(year + 1, 0, 1).getTime();
	db.function("in_year", (value) => Number(inYear(parseStoredTime(value))));
	const sessions = all(
		`select s.id, s.kind, s.project_id, s.created_at,
			${sessionColumns.has("requested_output") ? "s.requested_output = 'routine'" : "0"} or s.kind = 'subagent' helper,
			${sessionColumns.has("started_by_user") ? "s.started_by_user" : "0"} or coalesce(t.created_by, '') = 'user' mine,
			${sessionColumns.has("moved_to") ? "s.moved_to" : "''"} moved_to
		from sessions s left join session_telemetry t on t.session_id = s.id
		where s.created_at < ?${sessionColumns.has("is_task_preparation") ? " and s.is_task_preparation = 0" : ""}`,
		range[1],
	);
	const eligible = new Set(sessions.map((row) => String(row.id)));
	// The app never lists helpers as sessions, but their work still counts.
	const listed = sessions.filter((row) => !row.helper);
	const listedIds = new Set(listed.map((row) => String(row.id)));
	const started = listed
		.map((row) => ({ id: String(row.id), kind: row.kind, mine: Boolean(row.mine), project: row.project_id, at: parseStoredTime(row.created_at) }))
		.filter((session): session is typeof session & { at: Date } => inYear(session.at))
		.sort((a, b) => a.at.getTime() - b.at.getTime());
	if (started.length === 0) return { stats: null, tally: previous };
	const known = new Set(started.map((session) => session.id));

	const perDay = new Map<number, number>();
	for (const session of started) perDay.set(dayNumber(session.at), (perDay.get(dayNumber(session.at)) ?? 0) + 1);
	const first = dayNumber(started[0].at);
	const last = dayNumber(started[started.length - 1].at);
	const days = Array.from({ length: last - first + 1 }, (_, k): [string, number] => [isoOfDayNumber(first + k), perDay.get(first + k) ?? 0]);
	const [busiest, busiestCount] = [...perDay].reduce((best, entry) => (entry[1] > best[1] ? entry : best));

	const turns = all("select handled_by_session_id sid, started_at a, completed_at b from conversation_turns where completed_at >= ? and started_at < ?", ...range);
	if (columns("session_terminal_turns").has("responded_at")) {
		for (const turn of all("select session_id sid, requested_at a, responded_at b from session_terminal_turns where responded_at >= ? and requested_at < ?", ...range)) turns.push(turn);
	}
	const edges: { at: Date; step: 1 | -1; sid: string }[] = [];
	let worked = 0;
	let longest = 0;
	const countingFrom = parseStoredTime(all("select tstamp from goose_db_version where version_id = ? and is_applied = 1 order by id desc limit 1", QUESTION_COUNT_MIGRATION)[0]?.tstamp);
	const askedFrom = countingFrom?.getTime() ?? start;
	let askedWorked = 0;
	for (const turn of turns) {
		const from = parseStoredTime(turn.a);
		const to = parseStoredTime(turn.b);
		const sid = String(turn.sid);
		if (!from || !to || !eligible.has(sid)) continue;
		const begin = Math.max(start, from.getTime());
		const finish = Math.min(end, to.getTime());
		if (finish <= begin) continue;
		worked += finish - begin;
		longest = Math.max(longest, finish - begin);
		if (known.has(sid)) askedWorked += Math.max(0, finish - Math.max(begin, askedFrom));
		if (!listedIds.has(sid)) continue;
		edges.push({ at: new Date(begin), step: 1, sid }, { at: new Date(finish), step: -1, sid });
	}
	edges.sort((a, b) => a.at.getTime() - b.at.getTime() || a.step - b.step);
	const live = new Map<string, number>();
	let peak = new Set<string>();
	let peakAt: Date | null = null;
	for (const { at, step, sid } of edges) {
		const running = (live.get(sid) ?? 0) + step;
		if (running > 0) live.set(sid, running);
		else live.delete(sid);
		if (live.size > peak.size) {
			peak = new Set(live.keys());
			peakAt = at;
		}
	}

	const tally = tallyCommands(db, year, range, previous);
	db.exec("create temp table wrapped_commands (cid text not null, tid text, n integer not null)");
	const insert = db.prepare("insert into temp.wrapped_commands values (?, ?, ?)");
	for (const [id, , turns] of tally.conversations) for (const [turn, n] of turns) insert.run(id, turn, n);
	const commandRows = all(
		`select coalesce(t.handled_by_session_id, c.session_id, c.current_session_id) sid, sum(w.n) n
		from temp.wrapped_commands w join conversations c on c.id = w.cid left join conversation_turns t on t.id = w.tid group by 1`,
	).filter((row) => eligible.has(String(row.sid)));
	const commands = new Map(commandRows.map((row) => [String(row.sid), num(row.n)]));

	// A merge made from the app stores only state_changed_at, as the provider is not read again.
	const viewers = columns("scm_viewer_logins").has("login");
	const linked = all(
		`select url, session_id sid, is_merged, merged, in_year(created_at_provider) or merged active, created_at_provider is not null dated, additions, ${viewers ? `p.author <> '' and exists (select 1 from scm_viewer_logins v where v.scope = p.scope) known,
			exists (select 1 from scm_viewer_logins v where v.scope = p.scope and v.login = p.author)` : "0 known, 0"} mine
		from (
			select *, is_merged and in_year(coalesce(merged_at_provider, state_changed_at)) merged,
				case when provider = 'github' then 'github' else provider || '|' || host end scope
			from pr
		) p`,
	);
	const prs = linked.filter((row) => row.active && (row.mine || !row.known) && eligible.has(String(row.sid)));
	const prState = new Map<string, "m" | "o">();
	for (const pr of prs) if (pr.merged || !prState.has(String(pr.sid))) prState.set(String(pr.sid), pr.merged ? "m" : "o");

	const artifactRows = columns("session_artifacts").has("created_at")
		? all(
				"select session_id sid, count(*) n from session_artifacts where created_at >= ? and created_at < ? and in_year(created_at) group by 1",
				...range,
			).filter((row) => eligible.has(String(row.sid)))
		: all("select session_id sid, count(*) n from session_artifacts group by 1").filter((row) => known.has(String(row.sid)));
	const artifacts = new Map(artifactRows.map((row) => [String(row.sid), num(row.n)]));
	const transfers = columns("session_transfers").has("dest_session_id")
		? all("select session_id sid, dest_host_id host, dest_session_id id from session_transfers where dest_session_id <> ''").filter((row) => known.has(String(row.sid)))
		: [];
	const links: WrappedLinks = {
		prs: linked.flatMap((row): WrappedLinks["prs"] => {
			const url = String(row.url);
			if (row.known && !row.mine) return [[url, ""]];
			if (row.active) return eligible.has(String(row.sid)) ? [[url, row.merged ? "m" : "o"]] : [];
			return row.dated ? [[url, row.is_merged ? "" : "old"]] : [];
		}),
		moved: [
			// Artifact files stay behind in a move to another computer, and are copied in a move to Cloud.
			...transfers.map((row): WrappedLinks["moved"][number] => [`${row.host}/${row.id}`, 0]),
			...listed.filter((row) => row.moved_to && known.has(String(row.id))).map((row): WrappedLinks["moved"][number] => {
				const move = JSON.parse(String(row.moved_to)) as { orgId: string; sessionId: string };
				return [`${move.orgId}/${move.sessionId}`, artifacts.get(String(row.id)) ?? 0];
			}),
		],
	};
	const asked = new Map(all("select session_id sid, waiting_input_count n from session_telemetry").filter((row) => known.has(String(row.sid))).map((row) => [String(row.sid), num(row.n)]));

	const usage = all(
		`select b.session_id sid, e.model_id model, sum(e.input_tokens) i, sum(e.cached_input_tokens) c, sum(e.output_tokens) o, sum(e.estimated_cost_nanos) cost
		from model_usage_events e join usage_bindings b on b.id = e.binding_id where e.created_at >= ? and e.created_at < ? and in_year(e.created_at) group by 1, 2`,
		...range,
	).filter((row) => eligible.has(String(row.sid)));
	// Deleting a session keeps its tokens as daily totals.
	const deleted = columns("deleted_session_account_usage").has("day")
		? all(
				"select model_id model, sum(input_tokens) i, sum(cached_input_tokens) c, sum(output_tokens) o, sum(estimated_cost_nanos) cost from deleted_session_account_usage where day >= ? and day < ? group by 1",
				`${year}-01-01`,
				`${year + 1}-01-01`,
			)
		: [];
	const byModel = new Map<string, { tokens: number; cost: number }>();
	const bySession = new Map<string, Map<string, number>>();
	for (const row of [...usage, ...deleted]) {
		const model = String(row.model || "");
		const tokens = num(row.i) + num(row.o);
		if (!model || tokens === 0) continue;
		const total = byModel.get(model) ?? { tokens: 0, cost: 0 };
		byModel.set(model, { tokens: total.tokens + tokens, cost: total.cost + num(row.cost) / 1e9 });
		if (row.sid === undefined) continue;
		const mine = bySession.get(String(row.sid)) ?? new Map<string, number>();
		bySession.set(String(row.sid), mine.set(model, (mine.get(model) ?? 0) + tokens));
	}
	const models = [...byModel].sort((a, b) => b[1].tokens - a[1].tokens);
	const modelIndex = new Map(models.map(([id], k) => [id, k]));
	const input = sum([...usage, ...deleted], (row) => num(row.i));

	const records = started.map((session): WrappedSession => {
		const used = [...(bySession.get(session.id) ?? [])];
		const top = used.reduce<[string, number] | null>((best, entry) => (!best || entry[1] > best[1] ? entry : best), null);
		return {
			d: dayNumber(session.at) - first,
			h: session.at.getHours(),
			o: session.kind === "orchestrator" ? 1 : 0,
			pr: prState.get(session.id) ?? "",
			cmd: commands.get(session.id) ?? 0,
			tok: sum(used, (entry) => entry[1]),
			m: top ? (modelIndex.get(top[0]) ?? -1) : -1,
			ask: asked.get(session.id) ?? 0,
			pk: peak.has(session.id) ? 1 : 0,
			art: artifacts.get(session.id) ?? 0,
			w: 0,
			u: session.mine ? 1 : 0,
		};
	});

	const stats: WrappedStats = {
		year,
		sessions: started.length,
		projects: new Set(started.map((session) => session.project).filter(Boolean)).size,
		first_day: isoOfDayNumber(first),
		days,
		active_days: perDay.size,
		busiest_day: { date: isoOfDayNumber(busiest), sessions: busiestCount },
		agent_hours: Math.round(worked / 360_000) / 10,
		longest_turn_min: Math.round(longest / 60_000),
		peak_parallel: peak.size,
		peak_parallel_day: peakAt ? isoDay(peakAt) : null,
		peak: peakAt ? { at_time: `${two(peakAt.getHours())}:${two(peakAt.getMinutes())}` } : null,
		commands: sum(commandRows, (row) => num(row.n)),
		prs: prs.length,
		prs_merged: prs.filter((pr) => pr.merged).length,
		prs_mine: prs.length > 0 && prs.every((pr) => pr.mine),
		additions: sum(prs.filter((pr) => pr.merged), (pr) => num(pr.additions)),
		artifacts: sum(artifactRows, (row) => num(row.n)),
		models: models.map(([id, total], k) => ({
			id,
			tokens: total.tokens,
			cost: Math.round(total.cost * 100) / 100,
			sessions: records.filter((record) => record.m === k).length,
		})),
		tokens: sum(byModel.values(), (total) => total.tokens),
		cached_share: input ? Math.round((sum([...usage, ...deleted], (row) => num(row.c)) / input) * 1000) / 1000 : 0,
		cost_usd: Math.round(sum(byModel.values(), (total) => total.cost) * 100) / 100,
		asked_you: sum(asked.values(), (n) => n),
		asked_hours: Math.round(askedWorked / 360_000) / 10,
		asked_since: countingFrom && countingFrom > started[0].at ? isoDay(countingFrom) : null,
		per_session: records,
		links,
	};
	return { stats, tally };
}

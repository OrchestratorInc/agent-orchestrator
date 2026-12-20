import type { components } from "../../api/schema";

type SessionView = components["schemas"]["ControllersSessionView"];
type ArchiveSummary = components["schemas"]["SessionArchiveSummary"];

/**
 * The local workspace list polls only live sessions (`?active=true`). Terminated
 * sessions are most of a long-lived install (546 of 564 on one machine, ~97% of
 * the bytes), and they almost never change, so they are read on their own
 * (`?active=false`) and kept here. The live poll then costs ~30 KB instead of
 * ~950 KB, and its ETag is no longer broken by archive bytes riding along with
 * every live change.
 *
 * The archive is read again only when something says it moved:
 *   - the live list's archive summary (count per project) differs from the one
 *     seen at the last read: a session ended, was restored, or was deleted;
 *   - an event names a session the archive holds (rename, pin, a PR update);
 *   - any event arrives while a read is in flight, since that read may already
 *     hold a row the event changed;
 *   - a lifecycle refresh (reconnect, daemon restart), whose gap may hide anything;
 *   - the live list came from another daemon than the cached archive;
 *   - it is older than ARCHIVE_MAX_AGE_MS, as a backstop.
 */
export const ARCHIVE_MAX_AGE_MS = 5 * 60_000;

/** Raised when the archive answer came from another daemon than the live list. */
export class SessionArchiveSourceMismatchError extends Error {
	constructor() {
		super("The session archive was read from another daemon than the live list");
	}
}

type ArchiveState = {
	sessions: SessionView[];
	ids: Set<string>;
	summaryKey: string | undefined;
	// The daemon the archive was read from (its origin). An archive is never
	// reused or offered as a fallback for another daemon's live list.
	source: string;
	readAt: number;
	stale: boolean;
	// Which read produced it, so an older read finishing late cannot replace it.
	seq: number;
};

let state: ArchiveState | undefined;
// Bumped whenever the archive is marked stale, so a read that started before
// the change does not clear the mark when it lands.
let generation = 0;
let nextSeq = 0;
let inFlight: { generation: number; source: string; promise: Promise<SessionView[]> } | undefined;

/** A stable key for an archive summary; undefined when the daemon sent none. */
export function archiveSummaryKey(summary: ArchiveSummary | undefined | null): string | undefined {
	if (!summary) return undefined;
	const byProject = Object.entries(summary.byProject ?? {})
		.filter(([, count]) => count > 0)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([project, count]) => `${project}=${count}`)
		.join(",");
	return `${summary.total}|${byProject}`;
}

/**
 * Marks the cached archive stale. With no ids (a lifecycle refresh or an event
 * that could not be read) it always does. With ids, it does when one of them
 * is an archived session, or when a read is in flight: that read may already
 * hold a row the event changed, including one the last cache did not have.
 * Otherwise live-session churn leaves the archive alone. An empty id list is a
 * project-level event (the daemon leaves sessionId empty only for those), which
 * changes no archived row.
 */
export function markSessionArchiveStale(sessionIds?: readonly string[]): void {
	const named = sessionIds === undefined || sessionIds.some((id) => state?.ids.has(id));
	if (!named && !inFlight) return;
	if (state) state.stale = true;
	generation++;
}

/** Whether the cached archive must be read again before it is used. */
export function sessionArchiveNeedsRead(summary: ArchiveSummary | undefined | null, now = Date.now(), source = ""): boolean {
	if (!state || state.stale || state.source !== source) return true;
	const key = archiveSummaryKey(summary);
	// A daemon that sends no summary gives no way to tell; read every time, as
	// the single unfiltered list did.
	if (key === undefined || key !== state.summaryKey) return true;
	return now - state.readAt >= ARCHIVE_MAX_AGE_MS;
}

/**
 * The terminated sessions, from the cache when it is still current, otherwise
 * from `read`. `source` names the daemon the live list came from; the cache is
 * only reused, and only offered as a fallback, for that same daemon.
 * Concurrent callers share one read. A failed read falls back to the last good
 * archive from the same daemon (left stale, so the next refresh tries again).
 * With none it returns no archived sessions and stores nothing, so the live
 * sidebar still loads and the next refresh reads the archive again.
 */
export async function readSessionArchive(
	summary: ArchiveSummary | undefined | null,
	read: () => Promise<SessionView[]>,
	now = Date.now(),
	source = "",
): Promise<SessionView[]> {
	if (!sessionArchiveNeedsRead(summary, now, source)) return state!.sessions;
	if (inFlight && inFlight.generation === generation && inFlight.source === source) return inFlight.promise;
	const startedGeneration = generation;
	const seq = ++nextSeq;
	const summaryKey = archiveSummaryKey(summary);
	const promise = read().then(
		(sessions) => {
			// A newer read already landed: keep it, and keep any staleness it carries.
			// Its sessions stand in for this read's only when they are from the
			// same daemon; otherwise this read's own (already checked) sessions do.
			if (state && state.seq > seq) return state.source === source ? state.sessions : sessions;
			state = {
				sessions,
				ids: new Set(sessions.map((session) => session.id)),
				summaryKey,
				source,
				readAt: now,
				stale: generation !== startedGeneration,
				seq,
			};
			return sessions;
		},
		() => {
			if (state && state.source === source) {
				state.stale = true;
				return state.sessions;
			}
			return [];
		},
	);
	inFlight = { generation: startedGeneration, source, promise };
	try {
		return await promise;
	} finally {
		if (inFlight?.promise === promise) inFlight = undefined;
	}
}

/**
 * Live and archived sessions as the single unfiltered list returned them. The
 * daemon orders both lists by (project, number); the number is not in the view,
 * but it grows with creation time, so the two are merged by project and then
 * creation time, each keeping its own order. A session in both (restored
 * between the two reads) is taken from the live list.
 */
export function mergeLiveAndArchivedSessions(live: SessionView[], archived: SessionView[]): SessionView[] {
	if (archived.length === 0) return live;
	const liveIds = new Set(live.map((session) => session.id));
	const rest = archived.filter((session) => !liveIds.has(session.id));
	if (rest.length === 0) return live;
	if (live.length === 0) return rest;
	const merged: SessionView[] = [];
	let i = 0;
	let j = 0;
	while (i < live.length && j < rest.length) {
		if (compareListPosition(live[i]!, rest[j]!) <= 0) merged.push(live[i++]!);
		else merged.push(rest[j++]!);
	}
	while (i < live.length) merged.push(live[i++]!);
	while (j < rest.length) merged.push(rest[j++]!);
	return merged;
}

function compareListPosition(a: SessionView, b: SessionView): number {
	const projectA = a.projectId ?? "";
	const projectB = b.projectId ?? "";
	if (projectA !== projectB) return projectA < projectB ? -1 : 1;
	return (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0);
}

/** The daemon a response came from, by origin; "" when it cannot tell. */
export function responseSource(response: Response | undefined): string {
	try {
		return response?.url ? new URL(response.url).origin : "";
	} catch {
		return "";
	}
}

/** Drops the cached archive. For tests. */
export function resetSessionArchive(): void {
	state = undefined;
	inFlight = undefined;
	generation++;
}

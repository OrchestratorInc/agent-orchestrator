import type { components } from "../../../api/schema";
import type { WrappedSession, WrappedStats } from "../../../shared/wrapped";
import type { CloudCpClient } from "../../lib/cloud-cp";
import type { CloudCpSession } from "../../lib/cloud-cp/types";

type HostSession = components["schemas"]["ControllersSessionView"];

/** One session that ran on another machine or in Orchestrator Cloud: counts and dates only. */
export type ElsewhereSession = {
	id: string;
	/** The machine or organization it ran on. */
	box: string;
	where: 1 | 2;
	project?: string;
	createdAt: string;
	orchestrator: boolean;
	/** Known to be started by the person, not by an orchestrator or a schedule. */
	mine: boolean;
	prs: { url: string; state: string; updatedAt: string }[];
	artifacts: number;
};

// The lists date a change only by its latest update, so one from a later year is not claimed for this one.
const after = (year: number, updatedAt: string) => new Date(updatedAt).getFullYear() > year;

export const fromHost = (hostId: string, session: HostSession, year: number): ElsewhereSession => ({
	id: session.id,
	box: hostId,
	where: 1,
	project: session.projectId || undefined,
	createdAt: session.createdAt,
	orchestrator: session.kind === "orchestrator",
	mine: session.startedByUser === true,
	prs: session.prs ?? [],
	artifacts: (session.artifactFiles ?? []).filter((file) => file.registered !== false && !after(year, file.updatedAt)).length,
});

const fromCloud = (session: CloudCpSession): ElsewhereSession => ({
	id: session.id,
	box: session.orgId,
	where: 2,
	project: session.projectId || undefined,
	createdAt: session.createdAt,
	orchestrator: session.kind === "orchestrator",
	// The list names the person for a worker their orchestrator started too.
	mine: false,
	prs: session.prs ?? [],
	artifacts: session.artifactCount ?? 0,
});

export type Deadline = <T>(work: Promise<T>) => Promise<T>;

/** One wait shared by every source, so slow ones do not add up. */
export function deadline(ms: number): Deadline {
	const late = new Promise<never>((_, reject) => { setTimeout(() => reject(new DOMException("No answer in time", "TimeoutError")), ms); });
	late.catch(() => undefined);
	return (work) => Promise.race([work, late]);
}

/**
 * Every Cloud session this person started, in all their organizations. An
 * organization lists its other members' sessions too, and those their guests
 * asked for; they are not part of this person's year. One that moved to a
 * computer is counted there.
 */
export async function readCloudSessions(client: Pick<CloudCpClient, "me" | "listSessions">, inTime: Deadline): Promise<{ sessions: ElsewhereSession[]; unreached: boolean }> {
	const me = await inTime(client.me());
	const read = await Promise.all(me.organizations.map(async (org) => {
		const mine: ElsewhereSession[] = [];
		let unreached = false;
		let cursor: string | undefined;
		do {
			const list = await inTime(client.listSessions(org.id, { limit: 100, ...(cursor ? { cursor } : {}) })).catch(() => null);
			if (!list) {
				unreached = true;
				break;
			}
			for (const session of list.items) {
				const forGuest = session.requestedBy && session.requestedBy.userId !== me.user.id;
				if (session.createdByUserId === me.user.id && !forGuest && !session.movedAway) mine.push(fromCloud(session));
			}
			cursor = list.page.hasMore ? list.page.nextCursor : undefined;
		} while (cursor);
		return { mine, unreached };
	}));
	return {
		sessions: read.flatMap((org) => org.mine),
		unreached: read.some((org) => org.unreached),
	};
}

const DAY = 86_400_000;
const dayNumber = (date: Date) => Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY);
const isoOf = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);

const NOTHING_HERE = {
	sessions: 0,
	projects: 0,
	days: [],
	agent_hours: 0,
	longest_turn_min: 0,
	peak_parallel: 0,
	peak_parallel_day: null,
	peak: null,
	commands: 0,
	prs: 0,
	prs_merged: 0,
	additions: 0,
	artifacts: 0,
	models: [],
	tokens: 0,
	cached_share: 0,
	cost_usd: 0,
	asked_you: 0,
	per_session: [],
} satisfies Partial<WrappedStats>;

/**
 * Adds sessions from other machines to this computer's year. Dates, pull
 * requests and artifacts then cover every machine; hours, commands, tokens and
 * models stay this computer's, as the lists do not carry them. A session named
 * in `moved` is counted where it started, so only its pull requests and the
 * artifacts beyond those it moved with are added.
 */
export function withElsewhere(local: WrappedStats | null, listed: readonly ElsewhereSession[], year: number, unreached = false, moved: ReadonlyMap<string, number> = new Map()): WrappedStats | null {
	const dated = listed
		.map((session) => ({ ...session, at: new Date(session.createdAt) }))
		.filter((session) => session.at.getFullYear() === year);
	const movedWith = (session: ElsewhereSession) => moved.get(`${session.box}/${session.id}`);
	const sessions = dated.filter((session) => movedWith(session) === undefined);
	const artifacts = dated.reduce((total, session) => total + Math.max(0, session.artifacts - (movedWith(session) ?? 0)), 0);

	// Two sessions, or two machines, can work on one pull request. Only this computer knows whose it is.
	const here = new Map(local?.links?.prs);
	const prs = new Map<string, boolean>();
	const isMerged = (pr: ElsewhereSession["prs"][number]) => pr.state === "merged" && !after(year, pr.updatedAt);
	for (const session of dated) for (const pr of session.prs) {
		const known = here.get(pr.url);
		if (known === "" || (known === "old" && !isMerged(pr))) continue;
		prs.set(pr.url, prs.get(pr.url) || isMerged(pr));
	}
	const added = [...prs.keys()].filter((url) => !here.has(url) || here.get(url) === "old");
	const newlyMerged = [...prs].filter(([url, merged]) => merged && here.get(url) !== "m");

	if (sessions.length === 0 && (!local || (artifacts === 0 && added.length === 0 && newlyMerged.length === 0))) return local && (unreached ? { ...local, unreached } : local);

	const base = local ?? NOTHING_HERE;
	const localFirst = local ? Date.parse(local.first_day) / DAY : 0;
	const perDay = new Map<number, number>();
	base.days.forEach(([, count]: [string, number], index: number) => {
		if (count > 0) perDay.set(localFirst + index, count);
	});
	for (const { at } of sessions) perDay.set(dayNumber(at), (perDay.get(dayNumber(at)) ?? 0) + 1);
	const first = Math.min(...perDay.keys());
	const last = Math.max(...perDay.keys());
	const [busiest, busiestCount] = [...perDay].reduce((best, entry) => (entry[1] > best[1] ? entry : best));

	const records = [
		...base.per_session.map((session: WrappedSession) => ({ ...session, d: session.d + localFirst - first })),
		...sessions.map((session) => ({ ...session, prs: session.prs.filter((pr) => prs.has(pr.url)) })).map((session): WrappedSession => ({
			d: dayNumber(session.at) - first,
			h: session.at.getHours(),
			o: session.orchestrator ? 1 : 0,
			pr: session.prs.some(isMerged) ? "m" : session.prs.length > 0 ? "o" : "",
			cmd: 0,
			tok: 0,
			m: -1,
			ask: 0,
			pk: 0,
			art: session.artifacts,
			w: session.where,
			u: session.mine ? 1 : 0,
		})),
	].sort((a, b) => a.d - b.d || a.h - b.h);

	const boxes = new Map<string, { kind: "machine" | "cloud"; sessions: number }>();
	for (const { where, box } of sessions) {
		const key = where === 2 ? "cloud" : box;
		const entry = boxes.get(key) ?? { kind: where === 2 ? "cloud" as const : "machine" as const, sessions: 0 };
		entry.sessions += 1;
		boxes.set(key, entry);
	}

	return {
		...base,
		year,
		sessions: base.sessions + sessions.length,
		projects: base.projects + new Set(sessions.filter((session) => session.project).map((session) => `${session.box}/${session.project}`)).size,
		first_day: isoOf(first),
		days: Array.from({ length: last - first + 1 }, (_, k): [string, number] => [isoOf(first + k), perDay.get(first + k) ?? 0]),
		active_days: perDay.size,
		busiest_day: { date: isoOf(busiest), sessions: busiestCount },
		prs: base.prs + added.length,
		prs_merged: base.prs_merged + newlyMerged.length,
		prs_mine: Boolean(local?.prs_mine) && added.length === 0,
		prs_local: base.prs,
		artifacts: base.artifacts + artifacts,
		per_session: records,
		remote_sessions: sessions.length,
		machines: [...boxes.values()],
		...(unreached ? { unreached } : {}),
	};
}

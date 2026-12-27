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
	prs: { url: string; state: string }[];
	artifacts: number;
};

export const fromHost = (hostId: string, session: HostSession): ElsewhereSession => ({
	id: session.id,
	box: hostId,
	where: 1,
	project: session.projectId || undefined,
	createdAt: session.createdAt,
	orchestrator: session.kind === "orchestrator",
	prs: session.prs ?? [],
	artifacts: (session.artifactFiles ?? []).filter((file) => file.registered !== false).length,
});

const fromCloud = (session: CloudCpSession): ElsewhereSession => ({
	id: session.id,
	box: session.orgId,
	where: 2,
	project: session.projectId || undefined,
	createdAt: session.createdAt,
	orchestrator: session.kind === "orchestrator",
	prs: session.prs ?? [],
	artifacts: session.artifactCount ?? 0,
});

/**
 * Every Cloud session this person started, in all their organizations. An
 * organization lists its other members' sessions too; those are not part of
 * this person's year. One that moved to a computer is counted there.
 */
export async function readCloudSessions(client: Pick<CloudCpClient, "me" | "listSessions">): Promise<{ sessions: ElsewhereSession[]; unreached: boolean }> {
	const me = await client.me();
	const read = await Promise.allSettled(me.organizations.map(async (org) => {
		const mine: ElsewhereSession[] = [];
		let cursor: string | undefined;
		do {
			const { items, page } = await client.listSessions(org.id, { limit: 100, ...(cursor ? { cursor } : {}) });
			for (const session of items) if (session.createdByUserId === me.user.id && !session.movedAway) mine.push(fromCloud(session));
			cursor = page.hasMore ? page.nextCursor : undefined;
		} while (cursor);
		return mine;
	}));
	return {
		sessions: read.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
		unreached: read.some((result) => result.status === "rejected"),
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
 * models stay this computer's, as the lists do not carry them.
 */
export function withElsewhere(local: WrappedStats | null, listed: readonly ElsewhereSession[], year: number, unreached = false): WrappedStats | null {
	const sessions = listed
		.map((session) => ({ ...session, at: new Date(session.createdAt) }))
		.filter((session) => session.at.getFullYear() === year);
	if (sessions.length === 0) return local && (unreached ? { ...local, unreached } : local);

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

	// Two sessions can work on one pull request.
	const prs = new Map<string, boolean>();
	for (const session of sessions) for (const pr of session.prs) prs.set(pr.url, prs.get(pr.url) || pr.state === "merged");

	const records = [
		...base.per_session.map((session: WrappedSession) => ({ ...session, d: session.d + localFirst - first })),
		...sessions.map((session): WrappedSession => ({
			d: dayNumber(session.at) - first,
			h: session.at.getHours(),
			o: session.orchestrator ? 1 : 0,
			pr: session.prs.some((pr) => pr.state === "merged") ? "m" : session.prs.length > 0 ? "o" : "",
			cmd: 0,
			tok: 0,
			m: -1,
			ask: 0,
			pk: 0,
			art: session.artifacts,
			w: session.where,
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
		prs: base.prs + prs.size,
		prs_merged: base.prs_merged + [...prs.values()].filter(Boolean).length,
		prs_local: base.prs,
		artifacts: base.artifacts + sessions.reduce((total, session) => total + session.artifacts, 0),
		per_session: records,
		remote_sessions: sessions.length,
		machines: [...boxes.values()],
		...(unreached ? { unreached } : {}),
	};
}

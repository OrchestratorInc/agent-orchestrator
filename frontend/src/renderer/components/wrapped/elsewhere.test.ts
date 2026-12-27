import { expect, it, vi } from "vitest";
import type { WrappedStats } from "../../../shared/wrapped";
import type { CloudCpSession } from "../../lib/cloud-cp/types";
import { readCloudSessions, withElsewhere, type ElsewhereSession } from "./elsewhere";

const session = (over: Partial<ElsewhereSession>): ElsewhereSession => ({
	id: "s", box: "host", where: 1, project: "p", createdAt: "2026-03-01T12:00:00", orchestrator: false, prs: [], artifacts: 0, ...over,
});
const local = {
	year: 2026, sessions: 3, projects: 1, first_day: "2026-03-03", days: [["2026-03-03", 1], ["2026-03-04", 0], ["2026-03-05", 2]], active_days: 2,
	busiest_day: { date: "2026-03-05", sessions: 2 }, prs: 1, prs_merged: 1, artifacts: 1, tokens: 500,
	per_session: [0, 2, 2].map((d) => ({ d, h: 9, o: 0, pr: "", cmd: 0, tok: 0, m: -1, ask: 0, pk: 0, art: 0, w: 0 })),
} as unknown as WrappedStats;

it("adds other machines and Cloud to this computer's days, pull requests and artifacts", () => {
	const pr = { url: "https://github.com/a/b/pull/1", state: "open" };
	const all = withElsewhere(local, [
		session({ prs: [pr] }),
		session({ where: 2, box: "org", createdAt: "2026-03-05T20:00:00", prs: [{ ...pr, state: "merged" }], artifacts: 2 }),
		session({ createdAt: "2025-12-01T12:00:00" }),
	], 2026)!;
	expect(all).toMatchObject({
		sessions: 5, projects: 3, first_day: "2026-03-01", active_days: 3, busiest_day: { date: "2026-03-05", sessions: 3 },
		prs: 2, prs_merged: 2, prs_local: 1, artifacts: 3, tokens: 500, remote_sessions: 2,
		machines: [{ kind: "machine", sessions: 1 }, { kind: "cloud", sessions: 1 }],
	});
	expect(all.days).toEqual([["2026-03-01", 1], ["2026-03-02", 0], ["2026-03-03", 1], ["2026-03-04", 0], ["2026-03-05", 3]]);
	expect(all.per_session.map(({ d, w }) => [d, w])).toEqual([[0, 1], [2, 0], [4, 0], [4, 0], [4, 2]]);
});

it("makes a year from Cloud alone, and none from nothing", () => {
	expect(withElsewhere(null, [session({ where: 2 })], 2026)).toMatchObject({ sessions: 1, first_day: "2026-03-01", tokens: 0 });
	expect(withElsewhere(null, [], 2026, true)).toBeNull();
	expect(withElsewhere(local, [], 2026, true)).toMatchObject({ sessions: 3, unreached: true });
});

it("reads every page of the person's own Cloud sessions and says when an organization is missing", async () => {
	const cloud = (id: string, createdByUserId: string, movedAway = false) => ({ id, orgId: "a", createdByUserId, movedAway }) as CloudCpSession;
	const listSessions = vi.fn(async (orgId: string, query?: { cursor?: string }) => {
		if (orgId === "b") throw new Error("offline");
		return query?.cursor
			? { items: [cloud("2", "me"), cloud("moved", "me", true)], page: { hasMore: false } }
			: { items: [cloud("1", "me"), cloud("theirs", "teammate")], page: { hasMore: true, nextCursor: "next" } };
	});
	const read = await readCloudSessions({ me: async () => ({ user: { id: "me" }, organizations: [{ id: "a" }, { id: "b" }] }), listSessions } as unknown as Parameters<typeof readCloudSessions>[0]);
	expect(read.sessions.map(({ id }) => id)).toEqual(["1", "2"]);
	expect(read.unreached).toBe(true);
});

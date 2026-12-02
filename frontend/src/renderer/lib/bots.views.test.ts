import { describe, expect, it } from "vitest";
import {
	STANDALONE_PROJECT_KIND,
	STANDALONE_WORKSPACE_ID,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";
import { isBotSession, liveBotsOf, withoutBotSessions } from "./bots";
import { buildCommands } from "./command-palette";
import { buildSidebarSessionOrder } from "./sidebar-order";
import { archivedStandaloneSessions } from "./standalone-archive";

const session = (over: Partial<WorkspaceSession>): WorkspaceSession => ({
	id: "s",
	workspaceId: STANDALONE_WORKSPACE_ID,
	workspaceName: "Scratchpad",
	title: "s",
	provider: "claude-code",
	kind: "worker",
	status: "working",
	updatedAt: "2026-12-01T00:00:00Z",
	prs: [],
	...over,
});

const scratchpad = (sessions: WorkspaceSession[]): WorkspaceSummary => ({
	id: STANDALONE_WORKSPACE_ID,
	name: "Scratchpad",
	kind: STANDALONE_PROJECT_KIND,
	path: "",
	sessions,
});

describe("bot sessions appear only under their bot", () => {
	it("withoutBotSessions drops a bot's home and workers, keeps the rest", () => {
		const sessions = [session({ id: "plain" }), session({ id: "home", botHome: true }), session({ id: "worker", botId: "b1" })];
		expect(withoutBotSessions(sessions).map((s) => s.id)).toEqual(["plain"]);
	});

	it("keeps them out of the Scratchpad archive", () => {
		const archived = { status: "terminated", isTerminated: true } as const;
		const workspaces = [scratchpad([
			session({ id: "plain", ...archived }),
			session({ id: "home", botHome: true, ...archived }),
			session({ id: "worker", botId: "b1", ...archived }),
		])];
		expect(archivedStandaloneSessions(workspaces).map((s) => s.id)).toEqual(["plain"]);
	});

	it("keeps them out of the palette's session and attention rows", () => {
		const workspaces = [scratchpad([
			session({ id: "plain", title: "plain agent" }),
			session({ id: "home", title: "bot home", botHome: true }),
			session({ id: "worker", title: "bot worker", botId: "b1" }),
			session({ id: "worker-waiting", title: "bot worker waiting", botId: "b1", status: "needs_input" }),
		])];
		const sessionTitles = buildCommands({ workspaces })
			.filter((item) => item.group === "sessions" || item.group === "attention")
			.map((item) => item.title);
		expect(sessionTitles).toContain("plain agent");
		expect(sessionTitles.some((title) => String(title).startsWith("bot "))).toBe(false);
	});
});

describe("a deleted bot's sessions come back to the regular lists", () => {
	const live = liveBotsOf([{ id: "b1", homeSessionId: "home-1" }]);

	it("counts a session as a bot's only while its bot exists, matching a home by its id", () => {
		expect(isBotSession({ id: "w", botId: "b1" }, live)).toBe(true);
		expect(isBotSession({ id: "home-1", botHome: true }, live)).toBe(true);
		expect(isBotSession({ id: "w", botId: "gone" }, live)).toBe(false);
		expect(isBotSession({ id: "home-gone", botHome: true }, live)).toBe(false);
		expect(isBotSession({ id: "plain" }, live)).toBe(false);
	});

	it("counts every bot session until the bots list loads, and on a remote host", () => {
		expect(isBotSession({ id: "w", botId: "gone" })).toBe(true);
		expect(isBotSession({ id: "w", botId: "gone" }, liveBotsOf(undefined))).toBe(true);
		expect(isBotSession({ id: "w", botId: "gone", hostId: "remote" }, live)).toBe(true);
	});

	it("keeps a live bot's sessions out of ⌘1–9 and next/previous, so they match the sidebar's rows", () => {
		const workspaces = [scratchpad([
			session({ id: "plain" }),
			session({ id: "home-1", botHome: true }),
			session({ id: "worker", botId: "b1" }),
			session({ id: "orphan", botId: "gone" }),
		])];
		expect(buildSidebarSessionOrder({ workspaces, liveBots: live }).map((entry) => entry.sessionId)).toEqual(["plain", "orphan"]);
		expect(buildSidebarSessionOrder({ workspaces }).map((entry) => entry.sessionId)).toEqual(["plain"]);
	});

	it("shows a deleted bot's sessions in the Scratchpad archive and ⌘K again", () => {
		const archived = { status: "terminated", isTerminated: true } as const;
		expect(archivedStandaloneSessions([scratchpad([
			session({ id: "worker", botId: "b1", ...archived }),
			session({ id: "orphan", botId: "gone", ...archived }),
		])], live).map((s) => s.id)).toEqual(["orphan"]);
		const titles = buildCommands({
			workspaces: [scratchpad([session({ id: "worker", title: "live bot worker", botId: "b1" }), session({ id: "orphan", title: "deleted bot worker", botId: "gone" })])],
			liveBots: live,
		}).filter((item) => item.group === "sessions" || item.group === "attention").map((item) => item.title);
		expect(titles).toContain("deleted bot worker");
		expect(titles).not.toContain("live bot worker");
	});
});

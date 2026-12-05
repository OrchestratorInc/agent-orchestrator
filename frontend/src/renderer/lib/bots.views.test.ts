import { describe, expect, it } from "vitest";
import {
	STANDALONE_PROJECT_KIND,
	STANDALONE_WORKSPACE_ID,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";
import { isBotSession, withoutBotSessions } from "./bots";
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

describe("a deleted bot's sessions stay out of the regular lists", () => {
	// After a delete: the home keeps kind bot, botId is cleared, a worker keeps its parent.
	const deleted = [
		session({ id: "plain" }),
		session({ id: "old-home", botHome: true }),
		session({ id: "old-worker", parentSessionId: "old-home", botWorker: true }),
	];

	it("counts a session as a bot's from its own fields, with no bots list", () => {
		expect(isBotSession({ botHome: true })).toBe(true);
		expect(isBotSession({ botWorker: true })).toBe(true);
		expect(isBotSession({ botId: "b1" })).toBe(true);
		expect(isBotSession({})).toBe(false);
	});

	it("keeps them out of Cmd+1-9 and next/previous, matching the sidebar's rows", () => {
		expect(buildSidebarSessionOrder({ workspaces: [scratchpad(deleted)] }).map((entry) => entry.sessionId)).toEqual(["plain"]);
	});

	it("keeps them out of the Scratchpad archive and Cmd+K", () => {
		const archived = { status: "terminated", isTerminated: true } as const;
		expect(archivedStandaloneSessions([scratchpad(deleted.map((s) => ({ ...s, ...archived })))]).map((s) => s.id)).toEqual(["plain"]);
		const titles = buildCommands({ workspaces: [scratchpad(deleted.map((s) => ({ ...s, title: `${s.id} title` })))] })
			.filter((item) => item.group === "sessions" || item.group === "attention")
			.map((item) => item.title);
		expect(titles).toEqual(["plain title"]);
	});
});

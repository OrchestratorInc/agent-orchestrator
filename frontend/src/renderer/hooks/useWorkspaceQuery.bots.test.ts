import { beforeEach, describe, expect, it, vi } from "vitest";

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));

vi.mock("../lib/api-client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/api-client")>();
	return { ...actual, apiClient: { GET: getMock }, hasTrustedApiBaseUrl: () => true };
});
vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn().mockResolvedValue(undefined) }));

import { STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { isBotSession } from "../lib/bots";
import { botSessionFields, workspaceQueryOptions } from "./useWorkspaceQuery";

// Shaped as the daemon lists them: a bot's home session is projectless with
// kind "bot" and its botId; a worker the bot started is projectless with botId.
const view = (over: Record<string, unknown>) => ({
	id: "s",
	kind: "worker",
	harness: "claude-code",
	status: "working",
	activity: { state: "active", lastActivityAt: "2026-12-01T10:00:00Z" },
	isTerminated: false,
	displayName: "s",
	createdAt: "2026-12-01T10:00:00Z",
	lastEventAt: "2026-12-01T10:00:00Z",
	mode: "chat",
	...over,
});

describe("bot sessions in the local workspace list", () => {
	beforeEach(() => {
		getMock.mockReset().mockImplementation(async (url: string) => {
			if (url === "/api/v1/projects") return { data: { projects: [] } };
			if (url === "/api/v1/sessions") {
				return {
					data: {
						sessions: [
							view({ id: "standalone-2", kind: "bot", botId: "bot-1", displayName: "Test E2E Bots" }),
							view({ id: "standalone-3", botId: "bot-1", parentSessionId: "standalone-2", displayName: "Fix login" }),
							view({ id: "standalone-4", displayName: "Plain agent" }),
							// A deleted bot: its sessions' botId is cleared, its worker keeps its parent.
							view({ id: "standalone-6", kind: "bot", displayName: "Bot 1", isTerminated: true }),
							view({ id: "standalone-7", parentSessionId: "standalone-6", displayName: "Old bot worker", isTerminated: true }),
							// A session another (non-bot) session started stays an ordinary session.
							view({ id: "standalone-8", parentSessionId: "standalone-4", displayName: "Helper" }),
						],
					},
				};
			}
			throw new Error(`unexpected GET ${url}`);
		});
	});

	it("marks a bot's home session and its workers on the standalone sessions the sidebar lists", async () => {
		const workspaces = (await workspaceQueryOptions.queryFn()) as WorkspaceSummary[];
		const standalone = workspaces.find((workspace) => workspace.id === STANDALONE_WORKSPACE_ID)!;
		const byId = new Map(standalone.sessions.map((session) => [session.id, session]));
		expect(byId.get("standalone-2")).toMatchObject({ botHome: true });
		expect(byId.get("standalone-2")?.botId).toBeUndefined();
		expect(byId.get("standalone-3")).toMatchObject({ botId: "bot-1" });
		expect(byId.get("standalone-4")).not.toHaveProperty("botId");
		expect(byId.get("standalone-4")).not.toHaveProperty("botHome");
		expect(standalone.sessions.filter((session) => isBotSession(session)).map((session) => session.id)).toEqual(["standalone-2", "standalone-3", "standalone-6", "standalone-7"]);
	});

	it("keeps a deleted bot's home and workers marked, from the sessions alone", async () => {
		const workspaces = (await workspaceQueryOptions.queryFn()) as WorkspaceSummary[];
		const byId = new Map(workspaces.find((workspace) => workspace.id === STANDALONE_WORKSPACE_ID)!.sessions.map((session) => [session.id, session]));
		expect(byId.get("standalone-6")).toMatchObject({ botHome: true });
		expect(byId.get("standalone-7")).toMatchObject({ botWorker: true, parentSessionId: "standalone-6" });
		expect(byId.get("standalone-7")).not.toHaveProperty("botId");
		expect(byId.get("standalone-8")).toMatchObject({ parentSessionId: "standalone-4" });
		expect(byId.get("standalone-8")).not.toHaveProperty("botWorker");
	});
});

describe("botSessionFields", () => {
	it("is botHome for a home session, botId for a bot's session, nothing otherwise", () => {
		expect(botSessionFields({ kind: "bot", botId: "b1" })).toEqual({ botHome: true });
		expect(botSessionFields({ kind: "worker", botId: "b1" })).toEqual({ botId: "b1" });
		expect(botSessionFields({ kind: "worker" })).toEqual({});
	});

	it("marks a worker whose parent is a bot's home, with or without its botId", () => {
		const homes = new Set(["home-1"]);
		expect(botSessionFields({ kind: "worker", parentSessionId: "home-1" }, homes)).toEqual({ parentSessionId: "home-1", botWorker: true });
		expect(botSessionFields({ kind: "worker", botId: "b1", parentSessionId: "home-1" }, homes)).toEqual({ parentSessionId: "home-1", botId: "b1", botWorker: true });
		expect(botSessionFields({ kind: "worker", parentSessionId: "other" }, homes)).toEqual({ parentSessionId: "other" });
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));

import { fetch as expoFetch } from "expo/fetch";
import { ApiError, addProjectRepo, setOrchestratorIdentity, apiRequest, createOrchestratorProject, delegateTask, setOrchestratorAgent, getAgentModels, getArchivedPRSessions, getArchivedSessions, getPreview, getSessions, getSettings, launchOrchestrator, mobileReachablePreviewURL, pinSession, renameSession, restoreSession, resumeSessionAgent, setOrchestratorNotifications, setSessionAutoInjectCI, setSessionAutoInjectReview, setSessionAutoReview, spawnSession, unpinSession, resetArchivePagingProbes } from "./api";
import * as chatApi from "./chat/api";
import { UNREACHABLE_ACTION_COPY, UnreachableError, userFacingError } from "./connectionError";
import type { ServerConfig } from "./config";

// A daemon that pages its archive answers the live-only poll with its size.
const NO_ARCHIVE = { total: 0, byProject: {} };
const {
	acknowledgeSessionInterfaceTransitionNotice,
	getConversationPage,
	getReviewerConversationPage,
	getWorkspacePaths,
	interruptReviewerConversation,
	resolveReviewerApproval,
	resolveReviewerInput,
	sendReviewerConversationMessage,
} = chatApi;

const cfg: ServerConfig = { host: "ao.test", httpPort: "3011", muxPort: "3011", secure: false, password: "secret12" };

describe("mobile Chat API boundaries", () => {
	beforeEach(() => {
		resetArchivePagingProbes();
		vi.stubGlobal("fetch", vi.fn());
	});
	afterEach(() => vi.unstubAllGlobals());

	it("explicitly creates workers in Chat mode by default", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ session: { id: "w-1", projectId: "p-1", mode: "chat" } }, 201));
		const session = await spawnSession(cfg, { projectId: "p-1", harness: "codex" });
		const [, init] = vi.mocked(fetch).mock.calls[0];
		expect(JSON.parse(String(init?.body))).toMatchObject({ projectId: "p-1", harness: "codex", kind: "worker", mode: "chat" });
		expect(session.mode).toBe("chat");
		expect(init?.headers).toMatchObject({ Authorization: "Bearer secret12" });
		expect(init?.headers).not.toHaveProperty("X-AO-Attachment-Upload");
	});

	it("creates a standalone worker without a project and keeps its model override", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ session: { id: "standalone-1", mode: "chat" } }, 201));
		const session = await spawnSession(cfg, { harness: "codex", model: "gpt-5", prompt: "Review this", clientRequestId: "request-1" });
		const [url, init] = vi.mocked(fetch).mock.calls[0];
		expect(url).toBe("http://ao.test:3011/api/v1/sessions");
		expect(JSON.parse(String(init?.body))).toEqual({
			prompt: "Review this", harness: "codex", model: "gpt-5", mode: "chat", kind: "worker", clientRequestId: "request-1",
		});
		expect(session).toMatchObject({ id: "standalone-1", projectId: "", mode: "chat" });
	});

	it("loads a project-scoped model catalog for the selected agent", async () => {
		vi.mocked(fetch).mockResolvedValue(response({
			agentId: "codex", selectionMode: "catalog", allowCustom: true,
			models: [{ id: "gpt-5", label: "GPT-5", isDefault: true }],
			source: "codex", stale: false, fetchedAt: "2026-08-09T00:00:00Z",
		}));
		const catalog = await getAgentModels(cfg, "codex", "project one");
		expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("http://ao.test:3011/api/v1/agents/codex/models?catalogOnly=true&projectId=project%20one");
		expect(catalog.models[0]).toMatchObject({ id: "gpt-5", isDefault: true });
	});

	it("keeps re-reading a catalog the daemon is still discovering until its models arrive", async () => {
		vi.useFakeTimers();
		try {
			// A cold load can outlast the old 20-read window: readiness waits up to
			// 30s before discovery gets its own budget.
			const discovering = 40;
			for (let read = 0; read < discovering; read++) {
				vi.mocked(fetch).mockResolvedValueOnce(response({ agentId: "opencode", models: [], refreshState: "refreshing" }));
			}
			vi.mocked(fetch).mockResolvedValueOnce(response({ agentId: "opencode", models: [{ id: "big-pickle", label: "Big Pickle" }], refreshState: "idle" }));
			const polling = new AbortController();
			const addListener = vi.spyOn(polling.signal, "addEventListener");
			const removeListener = vi.spyOn(polling.signal, "removeEventListener");
			const pending = getAgentModels(cfg, "opencode", undefined, polling.signal);
			await vi.advanceTimersByTimeAsync(discovering * 1_500);
			const catalog = await pending;
			expect(vi.mocked(fetch)).toHaveBeenCalledTimes(discovering + 1);
			expect(catalog.models.map((model) => model.id)).toEqual(["big-pickle"]);
			expect(addListener.mock.calls.length).toBeGreaterThanOrEqual(discovering);
			expect(removeListener).toHaveBeenCalledTimes(addListener.mock.calls.length);
			for (const [, listener] of addListener.mock.calls) {
				expect(removeListener).toHaveBeenCalledWith("abort", listener);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops re-reading a discovering catalog when the view closes", async () => {
		vi.useFakeTimers();
		try {
			vi.mocked(fetch).mockImplementation(async () => response({ agentId: "opencode", models: [], refreshState: "refreshing" }));
			const polling = new AbortController();
			const pending = getAgentModels(cfg, "opencode", undefined, polling.signal);
			await vi.advanceTimersByTimeAsync(3_000);
			polling.abort();
			const catalog = await pending;
			const reads = vi.mocked(fetch).mock.calls.length;
			await vi.advanceTimersByTimeAsync(15_000);
			expect(vi.mocked(fetch).mock.calls.length).toBe(reads);
			expect(catalog.refreshState).toBe("refreshing");
		} finally {
			vi.useRealTimers();
		}
	});

	it("loads the model catalog without a project scope for standalone", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ agentId: "codex", models: [] }));
		await getAgentModels(cfg, "codex");
		expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("http://ao.test:3011/api/v1/agents/codex/models?catalogOnly=true");
	});

	// Over a tunnel the poll runs every two seconds; the archive is most of a
	// long-running machine's sessions, so the poll carries only its size.
	it("polls live workers only and reads the archive's size", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ archived: { total: 5, byProject: { "p-1": 4, "": 1 } }, sessions: [{ id: "w-1", projectId: "p-1", mode: "chat" }] }))
			.mockResolvedValueOnce(response({ sessions: [] }))
			.mockResolvedValueOnce(response({ projects: [] }));
		const result = await getSessions(cfg);
		expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("http://ao.test:3011/api/v1/sessions?active=true&kind=worker");
		expect(vi.mocked(fetch).mock.calls).toHaveLength(3);
		expect(result.archive).toEqual({ total: 5, byProject: { "p-1": 4, "": 1 } });
	});

	it("gives each orchestrator its project's V2 identity", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ archived: NO_ARCHIVE, sessions: [] }))
			.mockResolvedValueOnce(response({ sessions: [{ id: "o-1", projectId: "p-1", kind: "orchestrator", mode: "chat" }, { id: "o-2", projectId: "p-2", kind: "orchestrator", mode: "chat" }] }))
			.mockResolvedValueOnce(response({ projects: [
				{ id: "p-1", name: "app", rootManaged: true, identity: { name: "QA", nameSet: true, color: "teal.tuner", setUp: true } },
				{ id: "p-2", name: "site" },
			] }));
		const result = await getSessions(cfg);
		expect(result.projects?.[0]).toMatchObject({ id: "p-1", rootManaged: true, identity: { name: "QA", color: "teal.tuner" } });
		expect(result.orchestrators.find((o) => o.id === "o-1")?.identity).toMatchObject({ name: "QA", color: "teal.tuner", setUp: true });
		expect(result.orchestrators.find((o) => o.id === "o-2")).not.toHaveProperty("identity");
	});

	it("dates an orchestrator by its conversation, not by a restart", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ archived: NO_ARCHIVE, sessions: [] }))
			.mockResolvedValueOnce(response({ sessions: [
				{ id: "o-1", projectId: "p-1", kind: "orchestrator", mode: "chat", replyAt: "2026-12-21T10:00:00Z", updatedAt: "2026-12-21T12:00:00Z", latestMessage: " Both green. ", unread: true },
				{ id: "o-2", projectId: "p-2", kind: "orchestrator", mode: "chat", updatedAt: "2026-12-21T12:00:00Z" },
			] }))
			.mockResolvedValueOnce(response({ projects: [] }));
		const { orchestrators } = await getSessions(cfg);
		expect(orchestrators.find((o) => o.id === "o-1")).toMatchObject({ activityAt: "2026-12-21T10:00:00Z", latestMessage: "Both green.", unread: true });
		expect(orchestrators.find((o) => o.id === "o-2")?.activityAt).toBe("2026-12-21T12:00:00Z");
	});

	it("creates an orchestrator in its own folder with its identity set up", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(response({ project: { id: "p-9" } }, 201));
		await expect(createOrchestratorProject(cfg, { name: " PR Reviewer ", color: "violet.listener", objective: "Keep reviews moving.", objectiveTemplate: "pr-reviewer" })).resolves.toBe("p-9");
		const [url, init] = vi.mocked(fetch).mock.calls[0];
		expect(String(url)).toMatch(/\/api\/v1\/projects$/);
		expect(JSON.parse(String(init?.body))).toEqual({ path: "", name: "PR Reviewer", repos: [], config: { identity: { name: "PR Reviewer", color: "violet.listener", setUp: true, objective: "Keep reviews moving.", objectiveTemplate: "pr-reviewer" } } });
	});

	it("creates a template's orchestrator with its objective on a daemon that predates templates", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ error: "bad_request", code: "INVALID_JSON", message: "Invalid JSON body" }, 400))
			.mockResolvedValueOnce(response({ project: { id: "p-9" } }, 201));
		await expect(createOrchestratorProject(cfg, { name: "Ops", color: "blue", objective: "Keep reviews moving.", objectiveTemplate: "pr-reviewer" })).resolves.toBe("p-9");
		expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1]?.[1]?.body)).config.identity).toEqual({ name: "Ops", color: "blue", setUp: true, objective: "Keep reviews moving." });
	});

	it("saves a template's objective on a daemon that predates templates, and says it took no template", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ error: "bad_request", code: "INVALID_JSON", message: "unknown field objectiveTemplate" }, 400))
			.mockResolvedValueOnce(response({ project: { id: "p-9", identity: { name: "Ops", color: "blue", objective: "Keep reviews moving.", setUp: true } } }));
		const stored = await setOrchestratorIdentity(cfg, "p-9", { objective: "Keep reviews moving.", objectiveTemplate: "pr-reviewer" });
		expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1]?.[1]?.body))).toEqual({ objective: "Keep reviews moving." });
		expect(stored).toMatchObject({ objective: "Keep reviews moving." });
		expect(stored?.objectiveTemplate).toBeUndefined();
	});

	it("creates an orchestrator that runs the chosen agent, sending only the settings it names", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ project: { id: "p-9" } }, 201))
			.mockResolvedValueOnce(response({ project: { id: "p-10" } }, 201));
		await createOrchestratorProject(cfg, { name: "Ops", color: "blue.conductor", agent: { id: "codex", model: "gpt-5.5", effort: "high" } });
		await createOrchestratorProject(cfg, { name: "Amp", color: "blue.conductor", agent: { id: "amp", mode: "smart", model: "", effort: "" } });
		const bodies = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)).config.orchestrator);
		expect(bodies).toEqual([{ agent: "codex", agentConfig: { model: "gpt-5.5", effort: "high" } }, { agent: "amp", agentConfig: { mode: "smart" } }]);
	});

	it("sets a recovered orchestrator's agent over its stored config, refusing a newer change", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ project: { id: "p-9", configRevision: "r1", config: { identity: { color: "blue.conductor" }, orchestrator: { agent: "codex" } } } }))
			.mockResolvedValueOnce(response({ project: { id: "p-9" } }))
			.mockResolvedValueOnce(response({ project: { id: "p-9", configRevision: "r2", config: { identity: { color: "blue.conductor" }, orchestrator: { agent: "claude-code" } } } }))
			.mockResolvedValueOnce(response({ project: { id: "p-9" } }));
		await setOrchestratorAgent(cfg, "p-9", { id: "claude-code", model: "opus", effort: "high" });
		await setOrchestratorAgent(cfg, "p-9", undefined);
		const calls = vi.mocked(fetch).mock.calls;
		expect(String(calls[1][0])).toMatch(/\/api\/v1\/projects\/p-9\/config$/);
		expect(calls[1][1]?.method).toBe("PUT");
		expect(JSON.parse(String(calls[1][1]?.body))).toEqual({ config: { identity: { color: "blue.conductor" }, orchestrator: { agent: "claude-code", agentConfig: { model: "opus", effort: "high" } } }, baseRevision: "r1" });
		expect(JSON.parse(String(calls[3][1]?.body))).toEqual({ config: { identity: { color: "blue.conductor" } }, baseRevision: "r2" });
	});

	it("treats a repo already in the project as added", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(response({ error: "conflict", code: "PROJECT_REPO_ALREADY_ADDED", message: "already added" }, 409));
		await expect(addProjectRepo(cfg, "p-9", "/repos/app")).resolves.toBeUndefined();
	});

	it("tries a taken repo name again under the next one, so a retried create gets past a repo it already added", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ error: "conflict", code: "PROJECT_REPO_NAME_TAKEN", message: "name taken" }, 409))
			.mockResolvedValueOnce(response({ error: "conflict", code: "PROJECT_REPO_ALREADY_ADDED", message: "already added" }, 409));
		await expect(addProjectRepo(cfg, "p-9", "/repos/app/")).resolves.toBeUndefined();
		expect(vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ path: "/repos/app/" }, { path: "/repos/app/", name: "app-2" }]);
	});

	it("switches one orchestrator notification and answers the machine's saved choice", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(response({ defaultSessionMode: "chat", orchestratorNotifications: { needsYou: true, routines: true } }));
		await expect(setOrchestratorNotifications(cfg, { routines: true })).resolves.toEqual({ needsYou: true, routines: true });
		const [url, init] = vi.mocked(fetch).mock.calls[0];
		expect(String(url)).toMatch(/\/api\/v1\/settings\/orchestrator-notifications$/);
		expect(init?.method).toBe("PATCH");
		expect(JSON.parse(String(init?.body))).toEqual({ routines: true });
	});

	it("carries a worker's order and read state from the daemon to the board", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ archived: NO_ARCHIVE, sessions: [{
				id: "w-1", projectId: "p-1", mode: "chat",
				lastInteractionAt: "2026-12-15T10:00:00Z", lastUserMessageAt: "2026-12-15T09:59:00Z",
				replyAt: "2026-12-15T10:02:00Z", readAt: "2026-12-15T10:01:00Z", unread: true,
			}] }))
			.mockResolvedValueOnce(response({ sessions: [] }))
			.mockResolvedValueOnce(response({ projects: [] }));
		const [worker] = (await getSessions(cfg)).sessions;
		expect(worker).toMatchObject({
			lastInteractionAt: "2026-12-15T10:00:00Z", lastUserMessageAt: "2026-12-15T09:59:00Z",
			replyAt: "2026-12-15T10:02:00Z", readAt: "2026-12-15T10:01:00Z", unread: true,
		});
	});

	it("falls back to the full list on a daemon that predates paging, and remembers it", async () => {
		const archived = { id: "w-0", projectId: "p-1", mode: "chat", isTerminated: true };
		vi.mocked(fetch)
			// It understood active=true but has no summary: the archive is missing.
			.mockResolvedValueOnce(response({ sessions: [{ id: "w-1", projectId: "p-1", mode: "chat" }] }))
			.mockResolvedValueOnce(response({ sessions: [{ id: "w-1", projectId: "p-1", mode: "chat" }, archived] }))
			.mockResolvedValueOnce(response({ sessions: [] }))
			.mockResolvedValueOnce(response({ projects: [] }));
		const first = await getSessions(cfg);
		expect(vi.mocked(fetch).mock.calls.map(([url]) => url).slice(0, 2)).toEqual([
			"http://ao.test:3011/api/v1/sessions?active=true&kind=worker",
			"http://ao.test:3011/api/v1/sessions",
		]);
		expect(first.archive).toBeNull();
		expect(first.sessions.map((s) => s.id)).toEqual(["w-1", "w-0"]);

		vi.mocked(fetch).mockClear()
			.mockResolvedValueOnce(response({ sessions: [archived] }))
			.mockResolvedValueOnce(response({ sessions: [] }))
			.mockResolvedValueOnce(response({ projects: [] }));
		await getSessions(cfg);
		expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("http://ao.test:3011/api/v1/sessions");
		expect(vi.mocked(fetch).mock.calls).toHaveLength(3);
	});

	it("uses the first answer from a daemon too old to filter by state", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ sessions: [{ id: "w-1", projectId: "p-1", mode: "chat" }, { id: "w-0", projectId: "p-1", mode: "chat", isTerminated: true }] }))
			.mockResolvedValueOnce(response({ sessions: [] }))
			.mockResolvedValueOnce(response({ projects: [] }));
		const result = await getSessions(cfg);
		expect(vi.mocked(fetch).mock.calls).toHaveLength(3);
		expect(result.sessions.map((s) => s.id)).toEqual(["w-1", "w-0"]);
		expect(result.archive).toBeNull();
	});

	it("reads one archive page with its cursor", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(response({
			nextCursor: "after-w-2",
			sessions: [
				{ id: "w-2", projectId: "p-1", mode: "chat", isTerminated: true, updatedAt: "2026-10-02T00:00:00Z" },
				// Never drawn as archived, whatever the daemon sends.
				{ id: "w-live", projectId: "p-1", mode: "chat" },
				{ id: "o-1", projectId: "p-1", mode: "chat", kind: "orchestrator", isTerminated: true },
			],
		}));
		const page = await getArchivedSessions(cfg, { cursor: "after-w-3", projectId: "p-1" });
		expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("http://ao.test:3011/api/v1/sessions?active=false&kind=worker&limit=50&cursor=after-w-3&project=p-1");
		expect(page.nextCursor).toBe("after-w-2");
		expect(page.sessions.map((s) => s.id)).toEqual(["w-2"]);
		expect(page.sessions[0]).toMatchObject({ updatedAt: "2026-10-02T00:00:00Z", isTerminated: true });
	});

	it("reads archived workers by PR state, and tells a daemon that ignored the filter", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(response({
			prState: "merged",
			total: 3,
			version: "9f3a",
			nextCursor: "after-w-2",
			sessions: [
				{ id: "w-2", projectId: "p-1", mode: "chat", isTerminated: true, prs: [{ url: "https://github.com/a/b/pull/7", number: 7, state: "merged" }] },
				{ id: "w-live", projectId: "p-1", mode: "chat", isTerminated: false },
			],
		}));
		const page = await getArchivedPRSessions(cfg, { prState: "merged", cursor: "after-w-3", projectId: "p-1" });
		expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("http://ao.test:3011/api/v1/sessions?active=false&kind=worker&prState=merged&limit=100&cursor=after-w-3&project=p-1");
		expect(page).toMatchObject({ total: 3, nextCursor: "after-w-2", version: "9f3a" });
		expect(page?.sessions.map((s) => s.id)).toEqual(["w-2"]);
		expect(page?.sessions[0]?.prs?.[0]).toMatchObject({ number: 7, state: "merged" });

		// A page without a version reads as null: nothing can be proven unchanged.
		vi.mocked(fetch).mockResolvedValueOnce(response({ prState: "merged", total: 0, sessions: [] }));
		expect((await getArchivedPRSessions(cfg, { prState: "merged" }))?.version).toBeNull();

		// An older daemon answers with the plain archive and no echo.
		vi.mocked(fetch).mockResolvedValueOnce(response({ sessions: [{ id: "w-9", projectId: "p-1", mode: "chat", isTerminated: true }] }));
		expect(await getArchivedPRSessions(cfg, { prState: "merged" })).toBeNull();
	});

	it("preserves daemon pin facts used by the Agents ordering", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ archived: NO_ARCHIVE, sessions: [{ id: "w-1", projectId: "p-1", mode: "chat", activity: { state: "idle", lastActivityAt: "2026-08-08T10:00:00Z" }, updatedAt: "2026-08-09T10:00:00Z", isPinned: true, pinnedAt: "2026-08-09T10:00:00Z" }] }))
			.mockResolvedValueOnce(response({ sessions: [] }))
			.mockResolvedValueOnce(response({ projects: [] }));
		const result = await getSessions(cfg);
		expect(result.sessions[0]).toMatchObject({ isPinned: true, pinnedAt: "2026-08-09T10:00:00Z", lastActivityAt: "2026-08-08T10:00:00Z" });
	});

	it("preserves review automation policies from the session read model", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ archived: NO_ARCHIVE, sessions: [{
				id: "w-1", projectId: "p-1", mode: "chat",
				autoReviewEnabled: true, autoInjectReview: false, autoInjectCI: false,
			}] }))
			.mockResolvedValueOnce(response({ sessions: [] }))
			.mockResolvedValueOnce(response({ projects: [] }));

		const result = await getSessions(cfg);

		expect(result.sessions[0]).toMatchObject({
			autoReviewEnabled: true,
			autoInjectReview: false,
			autoInjectCI: false,
		});
	});

	it("uses safe review automation defaults with an older daemon", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ archived: NO_ARCHIVE, sessions: [{ id: "w-1", projectId: "p-1", mode: "chat" }] }))
			.mockResolvedValueOnce(response({ sessions: [] }))
			.mockResolvedValueOnce(response({ projects: [] }));

		const result = await getSessions(cfg);

		expect(result.sessions[0]).toMatchObject({
			autoReviewEnabled: false,
			autoInjectReview: true,
			autoInjectCI: true,
		});
	});

	it("updates all three review automation policies through their daemon routes", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ session: { id: "worker/7", autoReviewEnabled: true } }))
			.mockResolvedValueOnce(response({ session: { id: "worker/7", autoInjectReview: false } }))
			.mockResolvedValueOnce(response({ session: { id: "worker/7", autoInjectCI: false } }));

		const autoReview = await setSessionAutoReview(cfg, "worker/7", true);
		const injectReview = await setSessionAutoInjectReview(cfg, "worker/7", false);
		const injectCI = await setSessionAutoInjectCI(cfg, "worker/7", false);

		expect(vi.mocked(fetch).mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
			["http://ao.test:3011/api/v1/sessions/worker%2F7/auto-review", "PUT", JSON.stringify({ enabled: true })],
			["http://ao.test:3011/api/v1/sessions/worker%2F7/auto-inject-review", "PATCH", JSON.stringify({ autoInjectReview: false })],
			["http://ao.test:3011/api/v1/sessions/worker%2F7/auto-inject-ci", "PATCH", JSON.stringify({ autoInjectCI: false })],
		]);
		expect(autoReview.autoReviewEnabled).toBe(true);
		expect(injectReview.autoInjectReview).toBe(false);
		expect(injectCI.autoInjectCI).toBe(false);
	});

	it("uses the session actions API to rename and pin workers", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ ok: true, displayName: "Polish the app" }))
			.mockResolvedValueOnce(response({ ok: true }))
			.mockResolvedValueOnce(response({ ok: true }));

		await renameSession(cfg, "worker/7", "Polish the app");
		await pinSession(cfg, "worker/7");
		await unpinSession(cfg, "worker/7");

		expect(vi.mocked(fetch).mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
			["http://ao.test:3011/api/v1/sessions/worker%2F7", "PATCH", JSON.stringify({ displayName: "Polish the app" })],
			["http://ao.test:3011/api/v1/sessions/worker%2F7/pin", "POST", undefined],
			["http://ao.test:3011/api/v1/sessions/worker%2F7/pin", "DELETE", undefined],
		]);
	});

	it("preserves the daemon terminal handle used to attach native macOS PTYs", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({
				archived: NO_ARCHIVE,
				sessions: [{
					id: "w-1",
					projectId: "p-1",
					mode: "tui",
					terminalHandleId: "ptyhost-v1:w-1",
				}],
			}))
			.mockResolvedValueOnce(response({ sessions: [] }))
			.mockResolvedValueOnce(response({ projects: [] }));

		const result = await getSessions(cfg);

		expect(result.sessions[0]).toMatchObject({
			id: "w-1",
			terminalHandleId: "ptyhost-v1:w-1",
		});
	});

	it("maps a standalone session (no projectId on the wire) to an empty project id", async () => {
		// The daemon omits projectId for standalone agent sessions. Leaving it
		// undefined crashed SessionCard's shortLabel() in render on the store build.
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ archived: NO_ARCHIVE, sessions: [{ id: "s-1", mode: "chat" }] }))
			.mockResolvedValueOnce(response({ sessions: [] }))
			.mockResolvedValueOnce(response({ projects: [] }));

		const result = await getSessions(cfg);

		expect(result.sessions[0].projectId).toBe("");
	});

	it("delegates an optional empty task with explicit interface and model", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ ok: true, workerId: "w-2" }, 202))
			.mockResolvedValueOnce(response({ session: { id: "w-2", projectId: "p-1", harness: "codex", mode: "chat", provisionState: "failed", provisionError: "workspace setup failed" } }));
		const session = await delegateTask({ ...cfg, hostId: "h_A" }, { projectId: "p-1", brief: "", agent: "codex", model: "gpt-5", mode: "chat" });
		const [url, init] = vi.mocked(fetch).mock.calls[0];
		expect(url).toBe("http://ao.test:3011/api/v1/orchestrators/delegate");
		expect(JSON.parse(String(init?.body))).toEqual({ projectId: "p-1", brief: "", agent: "codex", model: "gpt-5", mode: "chat" });
		expect(init?.headers).toMatchObject({ Authorization: "Bearer secret12", "X-AO-Expected-Host-ID": "h_A" });
		expect(session).toMatchObject({ id: "w-2", projectId: "p-1", mode: "chat", provisionState: "failed", provisionError: "workspace setup failed" });
	});

	// As desktop's New chat sends it: Fast mode only when on, never a false the
	// daemon would have to read as "off" for an agent that has none.
	it("starts a task in Fast mode only when asked to", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ session: { id: "w-1", mode: "chat" } }, 201))
			.mockResolvedValueOnce(response({ session: { id: "w-2", mode: "chat" } }, 201))
			.mockResolvedValueOnce(response({ ok: true, workerId: "w-3" }, 202))
			.mockResolvedValueOnce(response({ session: { id: "w-3", projectId: "p-1", mode: "chat" } }));
		await spawnSession(cfg, { harness: "codex", model: "gpt-5", fastMode: true });
		await spawnSession(cfg, { harness: "codex", model: "gpt-5", fastMode: false });
		await delegateTask(cfg, { projectId: "p-1", brief: "Go", agent: "codex", model: "gpt-5", mode: "chat", fastMode: true });
		const bodies = vi.mocked(fetch).mock.calls.map(([, init]) => init?.body && JSON.parse(String(init.body)));
		expect(bodies[0]).toMatchObject({ harness: "codex", model: "gpt-5", fastMode: true });
		expect(bodies[1]).not.toHaveProperty("fastMode");
		expect(bodies[2]).toEqual({ projectId: "p-1", brief: "Go", agent: "codex", model: "gpt-5", fastMode: true, mode: "chat" });
	});

	it("forwards picked files as delegated worker attachments", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ ok: true, workerId: "w-3" }, 202))
			.mockResolvedValueOnce(response({ session: { id: "w-3", projectId: "p-1", harness: "codex", mode: "chat" } }));

		await delegateTask(cfg, {
			projectId: "p-1",
			brief: "Review this file",
			agent: "codex",
			mode: "chat",
			attachments: [{ mimeType: "text/plain", data: "aGVsbG8=" }],
		});

		const [, init] = vi.mocked(fetch).mock.calls[0];
		expect(JSON.parse(String(init?.body))).toEqual({
			projectId: "p-1",
			brief: "Review this file",
			agent: "codex",
			mode: "chat",
			attachments: [{ mimeType: "text/plain", data: "aGVsbG8=" }],
		});
	});

	it.each([
		["spawn", () => spawnSession(cfg, { projectId: "p-1", attachments: [{ mimeType: "text/plain", data: "aGVsbG8=" }] }), { session: { id: "w-1", projectId: "p-1" } }],
		["delegate", () => delegateTask(cfg, { projectId: "p-1", brief: "Review", mode: "chat", attachments: [{ mimeType: "text/plain", data: "aGVsbG8=" }] }), { workerId: "w-1" }],
		["chat message", () => chatApi.sendConversationMessage(cfg, "w-1", { text: "Review", clientMessageId: "m-1", attachments: [{ mimeType: "image/png", data: "aGVsbG8=" }] }), { turnId: "t-1" }],
		["reviewer message", () => sendReviewerConversationMessage(cfg, "review-1", { text: "Review", clientMessageId: "m-1", attachments: [{ mimeType: "image/png", data: "aGVsbG8=" }] }), { turnId: "t-1" }],
		["chat staging", () => chatApi.stageConversationAttachments(cfg, "w-1", [{ mimeType: "image/png", data: "aGVsbG8=" }]), { paths: ["image.png"] }],
	])("keeps %s attachment uploads alive past the ordinary timeout", async (_name, request, body) => {
		vi.useFakeTimers();
		try {
			let reply!: (res: Response) => void;
			// A fresh answer per call: the liveness check reads its own.
			vi.mocked(fetch).mockImplementation(async () => response({ session: { id: "w-1", projectId: "p-1" } }));
			vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { reply = resolve; }));
			const pending = request();
			const [, init] = vi.mocked(fetch).mock.calls[0];
			if (_name !== "chat staging") {
				expect(init?.headers).toMatchObject({ "X-AO-Attachment-Upload": "1" });
			}
			await vi.advanceTimersByTimeAsync(12_001);
			expect(init?.signal?.aborted).toBe(false);
			reply(response(body));
			await pending;
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps an explicit TUI orchestrator request explicit", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ orchestrator: { id: "o-1", projectId: "p-1", mode: "tui" } }, 201));
		const orchestrator = await launchOrchestrator(cfg, "p-1", true, "tui");
		const [, init] = vi.mocked(fetch).mock.calls[0];
		expect(JSON.parse(String(init?.body))).toMatchObject({ projectId: "p-1", clean: true, mode: "tui" });
		expect(orchestrator.mode).toBe("tui");
	});

	it("resumes a stopped Chat controller without restoring the AO session", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ ok: true }));
		await resumeSessionAgent(cfg, "chat-1");
		const [url, init] = vi.mocked(fetch).mock.calls[0];
		expect(url).toBe("http://ao.test:3011/api/v1/sessions/chat-1/resume-agent");
		expect(init?.method).toBe("POST");
	});

	it("keeps terminated-session restoration as a distinct lifecycle operation", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ ok: true }));
		await restoreSession(cfg, "chat-terminated");
		const [url, init] = vi.mocked(fetch).mock.calls[0];
		expect(url).toBe("http://ao.test:3011/api/v1/sessions/chat-terminated/restore");
		expect(init?.method).toBe("POST");
	});

	it("lets the daemon pick the orchestrator's mode, so it can fall back to Terminal UI itself", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ orchestrator: { id: "o-1", projectId: "p-1" } }, 201));
		await launchOrchestrator(cfg, "p-1");
		const [, init] = vi.mocked(fetch).mock.calls[0];
		const body = JSON.parse(String(init?.body));
		expect(body).toEqual({ projectId: "p-1", clean: false });
	});

	it.each([
		["restore", () => restoreSession(cfg, "w-1"), "http://ao.test:3011/api/v1/sessions/w-1/restore"],
		["resume", () => resumeSessionAgent(cfg, "w-1"), "http://ao.test:3011/api/v1/sessions/w-1/resume-agent"],
		["orchestrator start", () => launchOrchestrator(cfg, "p-1"), "http://ao.test:3011/api/v1/orchestrators"],
		["spawn", () => spawnSession(cfg, { projectId: "p-1" }), "http://ao.test:3011/api/v1/sessions"],
	])("does not hang up on a %s while the project's Setup runs", async (_name, request, url) => {
		vi.useFakeTimers();
		try {
			let reply!: (res: Response) => void;
			// The machine keeps answering its liveness checks while Setup runs.
			vi.mocked(fetch).mockImplementation(async (input) => String(input).endsWith("/api/v1/identity")
				? response({ hostId: "h-1" })
				: new Promise<Response>((resolve) => { reply = resolve; }));
			const pending = request();
			const [calledUrl, init] = vi.mocked(fetch).mock.calls[0];
			expect(calledUrl).toBe(url);
			// A one-step Setup such as a dependency install, well past the ordinary 12 s.
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect(init?.signal?.aborted).toBe(false);
			expect(vi.mocked(fetch).mock.calls.filter(([u]) => String(u).endsWith("/api/v1/identity")).length).toBeGreaterThan(10);
			reply(response({ ok: true, orchestrator: { id: "o-1" }, session: { id: "w-1", projectId: "p-1" } }, 200));
			await pending;
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		["stops answering its checks", () => new Promise<Response>(() => {})],
		["refuses its checks", () => Promise.reject(new TypeError("Network request failed"))],
		// A tunnel that cannot reach the machine answers for itself.
		["is behind a tunnel answering 502", () => Promise.resolve(new Response("Bad gateway", { status: 502 }))],
		["is replaced by another machine at that address", () => Promise.resolve(response({ hostId: "h-other", apiVersion: 1 }))],
	])("gives up a Setup request within a minute when the machine %s, and lets a retry through", async (_name, identity) => {
		vi.useFakeTimers();
		try {
			let hostUp = false;
			vi.mocked(fetch).mockImplementation((input) => {
				if (String(input).endsWith("/api/v1/identity")) return hostUp ? Promise.resolve(response({ hostId: "h-1" })) : identity();
				// The restore's own socket never errors: a sleeping Mac or a dropped link.
				return hostUp ? Promise.resolve(response({ ok: true })) : new Promise<Response>(() => {});
			});
			const known = { ...cfg, hostId: "h-1" };
			const stuck = restoreSession(known, "w-1");
			const outcome = stuck.then(() => "resolved", (error: unknown) => error);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(await outcome).toBeInstanceOf(UnreachableError);
			// The shared entry is gone, so the next tap reaches the machine again.
			hostUp = true;
			await expect(restoreSession(known, "w-1")).resolves.toBeUndefined();
			expect(vi.mocked(fetch).mock.calls.filter(([u]) => String(u).endsWith("/w-1/restore"))).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps whether an archived session has a workspace to restore", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ sessions: [
			{ id: "w-1", projectId: "p-1", isTerminated: true, workspacePublished: false },
			{ id: "w-2", projectId: "p-1", isTerminated: true, workspacePublished: true },
			{ id: "w-3", projectId: "p-1", isTerminated: true },
			{ id: "w-4", projectId: "p-1", isTerminated: true, workspacePublished: false, needsResume: true },
		] }));
		const page = await getArchivedSessions(cfg);
		expect(page.sessions.map((s) => [s.id, s.workspacePublished, s.needsResume])).toEqual([
			["w-1", false, undefined], ["w-2", true, undefined], ["w-3", undefined, undefined], ["w-4", false, true],
		]);
	});

	it("treats a restore of a session that is already live as done", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ error: "conflict", code: "SESSION_NOT_RESTORABLE", message: "Session is not restorable" }, 409));
		await expect(restoreSession(cfg, "w-1")).resolves.toBeUndefined();
	});

	it("treats a resume of an agent the daemon now reports running as done", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ error: "conflict", code: "AGENT_NOT_EXITED", message: "The agent is still running" }, 409))
			.mockResolvedValueOnce(response({ session: { id: "w-1", projectId: "p-1", status: "working" } }));
		await expect(resumeSessionAgent(cfg, "w-1")).resolves.toBeUndefined();
		expect(vi.mocked(fetch).mock.calls[1]?.[0]).toBe("http://ao.test:3011/api/v1/sessions/w-1");
	});

	// Refused as "not exited" while the daemon still reports it stopped: nothing
	// was resumed, so the refusal reaches the user instead of a silent no-op.
	it.each(["exited", "errored"])("keeps the refusal when the daemon still reports the session %s", async (status) => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ error: "conflict", code: "AGENT_NOT_EXITED", message: "The agent is still running" }, 409))
			.mockResolvedValueOnce(response({ session: { id: "w-1", projectId: "p-1", status } }));
		await expect(resumeSessionAgent(cfg, "w-1")).rejects.toMatchObject({ status: 409, code: "AGENT_NOT_EXITED" });
	});

	it("keeps the refusal when the session cannot be read back", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ error: "conflict", code: "AGENT_NOT_EXITED", message: "The agent is still running" }, 409))
			.mockRejectedValueOnce(new TypeError("Network request failed"));
		await expect(resumeSessionAgent(cfg, "w-1")).rejects.toMatchObject({ status: 409, code: "AGENT_NOT_EXITED" });
	});

	it("still reports a restore the daemon refused for another reason", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ error: "conflict", code: "SESSION_OPEN_ELSEWHERE", message: "Open elsewhere" }, 409));
		await expect(restoreSession(cfg, "w-1")).rejects.toMatchObject({ status: 409, code: "SESSION_OPEN_ELSEWHERE" });
	});

	it("sends one restore for a session however many times it is asked for at once", async () => {
		let reply!: (res: Response) => void;
		vi.mocked(fetch).mockImplementation(async () => response({ ok: true }));
		vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { reply = resolve; }));
		const first = restoreSession(cfg, "w-1");
		const second = restoreSession(cfg, "w-1");
		const other = restoreSession(cfg, "w-2");
		reply(response({ ok: true }));
		await Promise.all([first, second]);
		await other;
		const restores = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/w-1/restore"));
		expect(restores).toHaveLength(1);
		// A later request is a new restore, not the finished one replayed.
		await restoreSession(cfg, "w-1");
		expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/w-1/restore"))).toHaveLength(2);
	});

	it("does not hold a restore on a new route behind one stuck on the old route", async () => {
		vi.useFakeTimers();
		try {
			vi.mocked(fetch).mockImplementation(async () => response({ ok: true }));
			vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>(() => {}));
			// The same machine (same host id), reached over another address.
			const lan = { ...cfg, hostId: "h-1" };
			const stuck = restoreSession(lan, "w-1").then(() => "resolved", (error: unknown) => error);
			const moved = { ...lan, host: "ao-tailnet.test" };
			await expect(restoreSession(moved, "w-1")).resolves.toBeUndefined();
			const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
			expect(urls).toEqual([
				"http://ao.test:3011/api/v1/sessions/w-1/restore",
				"http://ao-tailnet.test:3011/api/v1/sessions/w-1/restore",
			]);
			// The abandoned one ends inside the test: its old route never names the machine.
			await vi.advanceTimersByTimeAsync(60_000);
			expect(await stuck).toBeInstanceOf(UnreachableError);
		} finally {
			vi.useRealTimers();
		}
	});

	it("acknowledges the exact durable interface-transition notice", async () => {
		vi.mocked(fetch).mockResolvedValue(
			response({
				transition: {
					id: "transition/1",
					sessionId: "chat/1",
					sourceMode: "chat",
					targetMode: "tui",
					policy: "drain",
					phase: "recovery_required",
					createdAt: "2026-08-12T10:00:00Z",
					updatedAt: "2026-08-12T10:01:00Z",
					noticeAcknowledgedAt: "2026-08-13T08:00:00Z",
				},
			}),
		);
		const transition = await acknowledgeSessionInterfaceTransitionNotice(
			cfg,
			"chat/1",
			"transition/1",
		);
		const [url, init] = vi.mocked(fetch).mock.calls[0];
		expect(url).toBe(
			"http://ao.test:3011/api/v1/sessions/chat%2F1/interface-transition/transition%2F1/notice-acknowledgement",
		);
		expect(init?.method).toBe("PUT");
		expect(transition.noticeAcknowledgedAt).toBe("2026-08-13T08:00:00Z");
	});

	it("preserves daemon request IDs on API errors", async () => {
		vi.mocked(fetch).mockResolvedValue(response({
			error: "conflict",
			code: "SWITCH_IN_PROGRESS",
			message: "A controller switch is already running.",
			requestId: "request-mobile-1",
		}, 409));
		let thrown: unknown;
		try {
			await apiRequest(cfg, "/api/v1/sessions/w-1/interface-transition", { method: "POST" });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(ApiError);
		expect(thrown).toMatchObject({
			status: 409,
			code: "SWITCH_IN_PROGRESS",
			requestId: "request-mobile-1",
		});
	});

	it("keeps the daemon's message apart from the status line for display", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ error: "conflict", message: "A controller switch is already running." }, 409));
		const thrown = await apiRequest(cfg, "/api/v1/sessions/w-1/interface-transition", { method: "POST" }).catch((error: unknown) => error);
		expect(thrown).toMatchObject({ status: 409, detail: "A controller switch is already running." });
		expect((thrown as Error).message).toMatch(/^409\b/); // the log line keeps its status
		expect(userFacingError(thrown)).toBe("A controller switch is already running.");
	});

	it("throws a typed unreachable error instead of fetch's own wording", async () => {
		vi.mocked(fetch).mockRejectedValue(new TypeError("Network request failed"));
		const thrown = await apiRequest(cfg, "/api/v1/projects").catch((error: unknown) => error);
		expect(thrown).toBeInstanceOf(UnreachableError);
		expect(thrown).toMatchObject({ reason: "offline" });
		expect(userFacingError(thrown)).toBe(UNREACHABLE_ACTION_COPY);
	});

	it("uses daemon-advertised Chat harnesses and preserves workspace truncation", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ defaultSessionMode: "tui", chatHarnesses: ["codex", "claude-code", 42], standaloneDefault: { agent: "codex", model: "gpt-5.5", effort: "" } }))
			.mockResolvedValueOnce(response({ paths: ["README.md"], truncated: false }))
			.mockResolvedValueOnce(response({ error: "not_found" }, 404))
			.mockResolvedValueOnce(response({ files: [{ path: "src/app.ts", status: "modified" }, { path: "old.ts", status: "deleted" }], truncated: true }));
		expect(await getSettings(cfg)).toEqual({ defaultSessionMode: "tui", chatHarnesses: ["codex", "claude-code"], standaloneDefault: { agent: "codex", model: "gpt-5.5" } });
		expect(await getWorkspacePaths(cfg, "w-1")).toEqual({ paths: ["README.md"], truncated: false });
		// A daemon from before that route lists the files with their details.
		expect(await getWorkspacePaths(cfg, "w-1")).toEqual({ paths: ["src/app.ts"], truncated: true });
	});

	it("keeps explicit README previews and never authenticates external preview origins", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(response({ entry: "README.md" }));
		expect(await getPreview(cfg, "w-1")).toEqual({
			entry: "README.md",
			url: "http://ao.test:3011/api/v1/sessions/w-1/preview/files/README.md",
			authenticated: true,
		});
		vi.mocked(fetch).mockResolvedValueOnce(response({ previewUrl: "https://example.com/demo" }));
		expect(await getPreview(cfg, "w-1")).toMatchObject({
			url: "https://example.com/demo",
			authenticated: false,
		});
		expect(mobileReachablePreviewURL("http://127.0.0.1:5173", "ao.test")?.href).toBe("http://ao.test:5173/");
		expect(mobileReachablePreviewURL("http://localhost:5173", "2001:db8::5")?.href).toBe("http://[2001:db8::5]:5173/");
		expect(mobileReachablePreviewURL("http://127.0.0.1:5173", "https://macbook.local/")?.href).toBe("http://macbook.local:5173/");
		expect(mobileReachablePreviewURL("file:///tmp/demo.html", "ao.test")).toBeUndefined();
	});

	it("loads artifact previews through the authenticated configured host, including TLS tunnels", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(response({ entry: "pages/test page.html", source: "artifact", previewUrl: "http://ao-preview-artifact.obzg6ztjnrss2my.localhost:3002/pages/test%20page.html" }));
		expect(await getPreview({ ...cfg, host: "ao.example.com", httpPort: "443", secure: true }, "w-1")).toEqual({
			entry: "pages/test page.html",
			url: "https://ao.example.com:443/api/v1/sessions/w-1/preview/artifacts/pages/test%20page.html",
			authenticated: true,
		});
	});

	it("does not invent an app preview when the session has no selection", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(response({ sessionId: "w-1" }));
		expect(await getPreview(cfg, "w-1")).toBeNull();
	});

	it("maps the provider-neutral conversation wire model without inventing protocol state", async () => {
		vi.mocked(fetch).mockResolvedValue(response({
			conversationId: "c-1", sessionId: "w-1", harness: "claude-code", mode: "chat", controller: "busy",
			latestSequence: 2, oldestSequence: 1, hasMoreBefore: false, settings: {}, turns: [], messages: [],
			capabilities: ["config_options", "steer"],
			activities: [{ kind: "activity", id: "a-1", sequence: 2, revision: 1, activityKind: "approval", status: "pending", summary: "Run command", requestId: "req-1", detail: { output: { text: "legacy" }, decisions: [{ id: "accept" }] }, createdAt: "2026-08-05T00:00:00Z" }],
		}));
		const page = await getConversationPage(cfg, "w-1");
		expect(page.controller).toEqual({ state: "busy" });
		expect(page.capabilities).toEqual(["config_options", "steer"]);
		expect(page.items[0]).toMatchObject({ activityKind: "approval", requestId: "req-1", decisions: [{ id: "accept", label: "accept" }], detail: { output: { text: "legacy" } } });
	});

	it("keeps the first Chat payload small while allowing larger history pages", async () => {
		const wire = {
			conversationId: "c-1", sessionId: "w-1", harness: "codex", mode: "chat", controller: "idle",
			latestSequence: 0, oldestSequence: 0, hasMoreBefore: false, settings: {}, turns: [], messages: [], activities: [],
		};
		vi.mocked(fetch)
			.mockResolvedValueOnce(response(wire))
			.mockResolvedValueOnce(response(wire));

		await getConversationPage(cfg, "w-1");
		await getConversationPage(cfg, "w-1", 100);

		expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
			"http://ao.test:3011/api/v1/sessions/w-1/conversation?limit=50",
			"http://ao.test:3011/api/v1/sessions/w-1/conversation?limit=200&beforeSequence=100",
		]);
	});

	it("checks an uncertain attachment send by ID without reposting its image", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ outcome: "sent", duplicate: true }, 202));
		await chatApi.recoverSentConversationMessage(cfg, "w-1", "mobile-1");
		const [url, init] = vi.mocked(fetch).mock.calls[0];
		expect(url).toBe("http://ao.test:3011/api/v1/sessions/w-1/conversation/steer-or-send");
		expect(JSON.parse(String(init?.body))).toEqual({ clientMessageId: "mobile-1", recoverOnly: true });
	});

	it("uses reviewer-owned conversation routes for mobile review chat", async () => {
		const wire = {
			conversationId: "review-chat-1", sessionId: "w-1", harness: "codex", mode: "chat", controller: "ready",
			latestSequence: 0, oldestSequence: 0, hasMoreBefore: false, settings: {}, turns: [], messages: [], activities: [],
			capabilities: ["steer", "rollback", "config_options"],
		};
		vi.mocked(fetch)
			.mockResolvedValueOnce(response(wire))
			.mockResolvedValueOnce(response({ turnId: "turn-1", duplicate: false }, 202))
			.mockImplementation(async () => response({}));

		const page = await getReviewerConversationPage(cfg, "review/1");
		await sendReviewerConversationMessage(cfg, "review/1", { text: "fix this", clientMessageId: "mobile-1" });
		await resolveReviewerApproval(cfg, "review/1", "request/1", "accept");
		await resolveReviewerInput(cfg, "review/1", "input/1", "accept", { answer: "yes" });
		await interruptReviewerConversation(cfg, "review/1");

		expect(page.capabilities).toEqual([]);
		expect(vi.mocked(fetch).mock.calls[1][1]?.headers).not.toHaveProperty("X-AO-Attachment-Upload");
		expect(vi.mocked(fetch).mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
			["http://ao.test:3011/api/v1/reviews/review%2F1/conversation?limit=50", undefined],
			["http://ao.test:3011/api/v1/reviews/review%2F1/conversation/messages", "POST"],
			["http://ao.test:3011/api/v1/reviews/review%2F1/conversation/approvals/request%2F1/resolve", "POST"],
			["http://ao.test:3011/api/v1/reviews/review%2F1/conversation/inputs/input%2F1/resolve", "POST"],
			["http://ao.test:3011/api/v1/reviews/review%2F1/conversation/interrupt", "POST"],
		]);
	});

	it("delivers the global event stream without filtering out other sessions", async () => {
		vi.mocked(expoFetch).mockResolvedValue(new Response([
			'id: 1\ndata: {"seq":1,"projectId":"p-1","sessionId":"w-1","type":"session_updated","payload":{"conversationId":"c-1"},"createdAt":"2026-08-11"}\n\n',
			'id: 2\ndata: {"seq":2,"projectId":"p-1","sessionId":"w-2","type":"session_updated","payload":{"conversationId":"c-2"},"createdAt":"2026-08-11"}\n\n',
		].join("")) as unknown as Awaited<ReturnType<typeof expoFetch>>);
		const streamGlobalEvents = (
			chatApi as unknown as {
				streamGlobalConversationEvents?: (
					cfg: ServerConfig,
					after: number,
					signal: AbortSignal,
					onEvent: (event: { sessionId?: string }) => void,
				) => Promise<number>;
			}
		).streamGlobalConversationEvents;
		const sessions: string[] = [];

		const cursor = await streamGlobalEvents?.(cfg, 0, new AbortController().signal, (event) => {
			if (event.sessionId) sessions.push(event.sessionId);
		});

		expect(sessions).toEqual(["w-1", "w-2"]);
		expect(cursor).toBe(2);
	});

	// A cold-start replay against a busy daemon is ~200k events. Draining it in one
	// unbroken run starves the JS thread, which is also what services touches — the
	// board renders but ignores taps until the OS or the renderer gives up. The reader
	// must therefore hand the event loop back periodically, no matter how much is queued.
	it("yields to the event loop while draining a large replay", async () => {
		vi.mocked(expoFetch).mockResolvedValue(new Response(
			replayFrames(300),
		) as unknown as Awaited<ReturnType<typeof expoFetch>>);

		const streaming = chatApi.streamGlobalConversationEvents(
			cfg, 0, new AbortController().signal, () => {}, undefined, { yieldEvery: 50 },
		);
		// Queued after the read loop starts. It can only run if the loop yields a
		// macrotask mid-drain; a loop that only awaits already-resolved promises stays
		// entirely in the microtask queue and starves this.
		let eventLoopGotATurn = false;
		setTimeout(() => { eventLoopGotATurn = true; }, 0);

		await streaming;

		expect(eventLoopGotATurn).toBe(true);
	});

	it("advances the cursor without parsing payloads when nothing is subscribed", async () => {
		vi.mocked(expoFetch).mockResolvedValue(new Response(
			replayFrames(3),
		) as unknown as Awaited<ReturnType<typeof expoFetch>>);
		const parsed: number[] = [];
		const advanced: number[] = [];

		const cursor = await chatApi.streamGlobalConversationEvents(
			cfg, 0, new AbortController().signal, (event) => parsed.push(event.seq), undefined,
			{ wantsPayload: () => false, onCursorAdvance: (seq) => advanced.push(seq) },
		);

		expect(parsed).toEqual([]);
		expect(advanced).toEqual([1, 2, 3]);
		expect(cursor).toBe(3);
	});

	it("accepts the daemon's reset cursor after its event database is replaced", async () => {
		vi.mocked(expoFetch).mockResolvedValue(new Response(
			'id: 1\ndata: {"seq":1,"projectId":"p-1","sessionId":"w-1","type":"session_updated","createdAt":"2026-08-11"}\n\n',
			{ headers: { "X-AO-Event-After": "0" } },
		) as unknown as Awaited<ReturnType<typeof expoFetch>>);
		const received: number[] = [];

		const cursor = await chatApi.streamGlobalConversationEvents(
			cfg,
			100,
			new AbortController().signal,
			(event) => received.push(event.seq),
		);

		expect(received).toEqual([1]);
		expect(cursor).toBe(1);
	});

	it("asks for a compressed event stream and leaves Accept-Encoding to the native stack", async () => {
		vi.mocked(expoFetch).mockResolvedValue(new Response(
			replayFrames(1),
		) as unknown as Awaited<ReturnType<typeof expoFetch>>);

		await chatApi.streamGlobalConversationEvents(cfg, 7, new AbortController().signal, () => {});

		const [url, init] = vi.mocked(expoFetch).mock.lastCall!;
		expect(url).toBe("http://ao.test:3011/api/v1/events?after=7");
		expect(init?.headers).toEqual({
			Authorization: "Bearer secret12",
			Accept: "text/event-stream",
			"X-AO-Event-Stream-Compression": "1",
		});
	});
});

/** `count` well-formed SSE frames with sequences 1..count. */
function replayFrames(count: number): string {
	let out = "";
	for (let seq = 1; seq <= count; seq++) {
		out += `id: ${seq}\ndata: {"seq":${seq},"projectId":"p-1","sessionId":"w-1","type":"session_updated","payload":{"conversationId":"c-1"},"createdAt":"2026-08-11"}\n\n`;
	}
	return out;
}

function response(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

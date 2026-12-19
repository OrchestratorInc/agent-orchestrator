import { act, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { STANDALONE_PROJECT_KIND, STANDALONE_WORKSPACE_ID, type WorkspaceSession, type WorkspaceSummary } from "../../../types/workspace";

const env = vi.hoisted(() => {
	const listeners = new Set<() => void>();
	const state = {
		cloudEnabled: true,
		status: "authenticated" as "authenticated" | "unauthenticated",
		lidOn: false,
		hostId: undefined as string | undefined,
		memory: 90,
		suggestionsEnabled: true,
		/** A control plane that predates offering.cloudSuggestions. */
		legacyOffering: false,
		requests: [] as { id: string; sessionId: string; reason: string; workers: number; requestedAt: string }[],
		/** The daemon's fitness verdict per worker; ok when not named. */
		fitness: {} as Record<string, "ok" | "warn" | "block" | "unknown">,
		/** The scanner's reason code per worker it found something for. */
		reasons: {} as Record<string, string>,
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		setStatus: (status: "authenticated" | "unauthenticated") => {
			state.status = status;
			for (const listener of [...listeners]) listener();
		},
	};
	return state;
});
vi.mock("../../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: env.cloudEnabled, localEnabled: true, client: "", loading: false }) }));
vi.mock("../../../lib/cloud-session", () => ({
	useCloudSession: () => ({ status: useSyncExternalStore(env.subscribe, () => env.status) }),
}));
// Signed out there is no account, so the suggestion history switches scope on sign-in, as in the app.
vi.mock("../../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: {}, ready: true, baseUrl: "https://cp.test", userId: env.status === "authenticated" ? "u1" : "" }) }));
vi.mock("../../../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({
		org: { id: "org-1", offering: env.legacyOffering ? { providers: ["freestyle"] } : { providers: ["freestyle"], cloudSuggestions: { workersMin: 3, enabled: env.suggestionsEnabled } } },
	}),
}));
vi.mock("../../../hooks/useCloudBilling", () => ({ useCloudBilling: () => ({ data: undefined, dataUpdatedAt: 0 }) }));
vi.mock("../../../hooks/useStayAwake", () => ({ useStayAwake: () => ({ lidOn: env.lidOn }) }));
vi.mock("../../../lib/platform", async (importOriginal) => ({ ...(await importOriginal<object>()), isMacPlatform: () => true }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({ ...(await importOriginal<object>()), useParams: () => ({ hostId: env.hostId }) }));
const api = vi.hoisted(() => ({
	GET: vi.fn(),
	// The daemon checks each worker for what it needs from this computer.
	POST: vi.fn(async (path: string, init?: { body?: { sessionIds?: string[] } }) => (path === "/api/v1/sessions/move/fitness"
		? { data: { sessions: (init?.body?.sessionIds ?? []).map((sessionId) => ({ sessionId, fitness: { verdict: env.fitness[sessionId] ?? "ok", checkedAt: "", touches: 0, findings: env.reasons[sessionId] ? [{ code: env.reasons[sessionId], severity: env.fitness[sessionId], summary: "", remedy: "", evidence: [{ source: "worktree", sample: ".env" }] }] : [] } })) } }
		: {})),
	PUT: vi.fn(async () => ({})),
}));
vi.mock("../../../lib/api-client", async (importOriginal) => ({ ...(await importOriginal<object>()), apiClient: api }));
const capture = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../../lib/telemetry", async (importOriginal) => ({ ...(await importOriginal<object>()), captureRendererEvent: capture }));
const systemLoad = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../../../lib/bridge", async (importOriginal) => {
	const actual = await importOriginal<{ aoBridge: Record<string, unknown> }>();
	return { aoBridge: { ...actual.aoBridge, systemLoad } };
});
vi.mock("../MoveSessionsDialog", () => ({ MoveSessionsDialog: () => null }));

import { CloudSuggestionsHost } from "../CloudSuggestionsHost";
import { resetCloudSuggestionsStore, useCloudSuggestionsStore } from "../../../lib/cloud-suggestions/store";
import { workspaceQueryKey } from "../../../hooks/useWorkspaceQuery";
import { useUiStore } from "../../../stores/ui-store";
import { renderWithApp, workerSession } from "./helpers";

const now = Date.now();
const recent = new Date(now - 60_000).toISOString();
const orchestrator = workerSession("o1", { kind: "orchestrator", createdAt: new Date(now - 3_600_000).toISOString() });
const workers = ["w1", "w2", "w3"].map((id) => workerSession(id, { createdAt: recent }));

beforeEach(() => {
	window.localStorage.clear();
	resetCloudSuggestionsStore();
	Object.assign(env, { cloudEnabled: true, status: "authenticated", lidOn: false, hostId: undefined, memory: 90, suggestionsEnabled: true, legacyOffering: false, requests: [], fitness: {}, reasons: {} });
	systemLoad.read.mockReset();
	systemLoad.read.mockImplementation(async () => ({ memory: { usedPct: env.memory, source: "pressure" }, onBattery: false, readAt: 0 }));
	api.GET.mockReset();
	api.GET.mockImplementation(async (path: string) => {
		if (path === "/api/v1/projects/{id}") return { data: { status: "ok", project: { repo: "https://github.com/acme/api" } } };
		if (path === "/api/v1/desktop/cloud-suggestions/requests") return { data: { requests: env.requests }, response: { status: 200 } };
		return { data: undefined, response: { status: 404 } };
	});
	api.POST.mockClear();
	api.PUT.mockClear();
	capture.mockClear();
	useUiStore.setState({ moveSessionTarget: null });
});

function lastReport() {
	const calls = api.PUT.mock.calls as unknown as [string, { body: { sessions: { sessionId: string; wouldShow: boolean; blockedBy?: string }[]; signals: Record<string, unknown>; config: Record<string, unknown> } }][];
	return calls.at(-1)?.[1].body;
}

describe("CloudSuggestionsHost", () => {
	it("suggests running a strained orchestrator's new workers in cloud, with the server's threshold", async () => {
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(useCloudSuggestionsStore.getState().visible.map((s) => s.ruleId)).toEqual(["plan_workers_strain"]));
		expect(useCloudSuggestionsStore.getState().visible[0]).toMatchObject({ subjectSessionId: "o1", targetSessionIds: ["w1", "w2", "w3"], reason: { memoryUsedPct: 90 } });
		expect(useCloudSuggestionsStore.getState().signals.config?.workersMin).toBe(3);
	});

	it("reports its state for ao cloud advise", async () => {
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(lastReport()?.sessions.find((s) => s.sessionId === "o1")).toEqual(expect.objectContaining({ wouldShow: true })));
		expect(lastReport()?.signals).toMatchObject({ memoryUsedPct: 90, strained: true, strainMemory: true, runningLocalSessions: 3, signedIn: true });
		expect(lastReport()?.config).toMatchObject({ workersMin: 3, userEnabled: true });
	});

	it("answers advise for an orchestrator before it starts any worker", async () => {
		renderWithApp(<CloudSuggestionsHost />, [orchestrator]);
		await waitFor(() => expect(lastReport()?.sessions).toEqual([{ sessionId: "o1", wouldShow: true }]));
		expect(useCloudSuggestionsStore.getState().visible).toEqual([]);
	});

	it("offers a worker with something to keep here only for the person to tick, never one that needs this computer, and tells advise why", async () => {
		env.fitness = { w1: "block", w2: "warn", w3: "block" };
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(lastReport()?.sessions.find((s) => s.sessionId === "w1")).toEqual({ sessionId: "w1", wouldShow: false, blockedBy: "local_dependency" }));
		expect(api.POST).toHaveBeenCalledWith("/api/v1/sessions/move/fitness", { body: { sessionIds: ["w1", "w2", "w3"] } });
		// An agent's request moves only fit workers, so advise refuses w2 too.
		expect(lastReport()?.sessions.find((s) => s.sessionId === "w2")).toEqual({ sessionId: "w2", wouldShow: false, blockedBy: "local_dependency" });
		await waitFor(() => expect(useCloudSuggestionsStore.getState().visible.map((s) => s.ruleId)).toEqual(["plan_workers_strain"]));
		expect(useCloudSuggestionsStore.getState().visible[0]).toMatchObject({ targetSessionIds: ["w2"], reviewSessionIds: ["w2"], keptSessionIds: ["w1", "w3"] });
	});

	it("refuses an agent's request whose workers all have something to keep here, and records each one it held back", async () => {
		env.fitness = { w1: "warn", w2: "warn", w3: "block" };
		env.reasons = { w1: "secret_env_file", w2: "project_env", w3: "outside_run" };
		env.requests = [{ id: "r4", sessionId: "o1", reason: "3 workers", workers: 3, requestedAt: new Date(now).toISOString() }];
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(api.POST).toHaveBeenCalledWith("/api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome", { params: { path: { requestId: "r4" } }, body: { outcome: "blocked", blockedBy: "local_dependency" } }));
		const calls = capture.mock.calls as unknown as [string, Record<string, unknown>][];
		const held = calls.filter(([event]) => event === "ao.renderer.cloud_suggestion_held").map(([, properties]) => properties);
		expect(held).toEqual([
			{ rule: "agent_requested", verdict: "warn", reason: "secret_env_file", outcome: "refused" },
			{ rule: "agent_requested", verdict: "warn", reason: "project_env", outcome: "refused" },
		]);
		expect(useCloudSuggestionsStore.getState().visible.find((s) => s.ruleId === "agent_requested")).toBeUndefined();
	});

	it("moves only the fit workers of a plan", async () => {
		env.fitness = { w2: "block" };
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers, workerSession("w4", { createdAt: recent })]);
		await waitFor(() => expect(useCloudSuggestionsStore.getState().visible.map((s) => s.ruleId)).toEqual(["plan_workers_strain"]));
		expect(useCloudSuggestionsStore.getState().visible[0]).toMatchObject({ targetSessionIds: ["w1", "w3", "w4"], workers: 3 });
	});

	it("refuses an agent's request for good when every worker it covers needs this computer", async () => {
		env.fitness = { w1: "block", w2: "block", w3: "block" };
		env.requests = [{ id: "r3", sessionId: "o1", reason: "3 workers", workers: 3, requestedAt: new Date(now).toISOString() }];
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(api.POST).toHaveBeenCalledWith("/api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome", { params: { path: { requestId: "r3" } }, body: { outcome: "blocked", blockedBy: "local_dependency" } }));
		expect(useCloudSuggestionsStore.getState().visible).toEqual([]);
	});

	it("does not ask the daemon about workers while nothing could show", async () => {
		useCloudSuggestionsStore.getState().setUserEnabled(false);
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(api.PUT).toHaveBeenCalled());
		expect(api.POST).not.toHaveBeenCalledWith("/api/v1/sessions/move/fitness", expect.anything());
	});

	it("reports a project without a GitHub remote", async () => {
		api.GET.mockImplementation(async (path: string) => {
			if (path === "/api/v1/projects/{id}") return { data: { status: "ok", project: { repo: "https://gitlab.com/acme/api" } } };
			return { data: { requests: [] }, response: { status: 200 } };
		});
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(lastReport()?.sessions.find((s) => s.sessionId === "o1")).toEqual({ sessionId: "o1", wouldShow: false, blockedBy: "no_github_remote" }));
		expect(useCloudSuggestionsStore.getState().visible).toEqual([]);
	});

	it("does not look up the standalone chats group as a daemon project", async () => {
		const standaloneChat = workerSession("s1", { workspaceId: STANDALONE_WORKSPACE_ID, workspaceName: "Chats" });
		renderWithApp(<CloudSuggestionsHost />, [orchestrator], [
			{ id: STANDALONE_WORKSPACE_ID, name: "Chats", kind: STANDALONE_PROJECT_KIND, path: "", sessions: [standaloneChat] },
		]);
		await waitFor(() => expect(lastReport()?.sessions.find((s) => s.sessionId === "o1")).toEqual({ sessionId: "o1", wouldShow: true }));
		const projectLookups = (api.GET.mock.calls as unknown as [string, { params?: { path?: { id?: string } } }][])
			.filter(([path]) => path === "/api/v1/projects/{id}")
			.map(([, init]) => init.params?.path?.id);
		expect(projectLookups).toContain("p1");
		expect(projectLookups).not.toContain(STANDALONE_WORKSPACE_ID);
	});

	it("shows nothing and says why when the user turned suggestions off", async () => {
		useCloudSuggestionsStore.getState().setUserEnabled(false);
		env.requests = [{ id: "r1", sessionId: "o1", reason: "3 workers", workers: 3, requestedAt: new Date(now).toISOString() }];
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(api.POST).toHaveBeenCalledWith("/api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome", { params: { path: { requestId: "r1" } }, body: { outcome: "blocked", blockedBy: "user_switch_off" } }));
		expect(useCloudSuggestionsStore.getState().visible).toEqual([]);
		expect(useCloudSuggestionsStore.getState().history.handledRequests).toEqual(["r1"]);
		expect(lastReport()?.sessions.find((s) => s.sessionId === "o1")).toMatchObject({ wouldShow: false, blockedBy: "user_switch_off" });
	});

	it("does not refuse an agent's request for good while a remote host is in view: it waits", async () => {
		env.hostId = "host-2";
		env.requests = [{ id: "r2", sessionId: "o1", reason: "3 workers", workers: 3, requestedAt: new Date(now).toISOString() }];
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(api.PUT).toHaveBeenCalled());
		expect(api.POST).not.toHaveBeenCalledWith("/api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome", expect.anything());
		expect(useCloudSuggestionsStore.getState().history.handledRequests).toEqual([]);
	});

	it("shows nothing while a remote host is in view", async () => {
		env.hostId = "host-2";
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(api.PUT).toHaveBeenCalled());
		expect(useCloudSuggestionsStore.getState().visible).toEqual([]);
	});

	it("records the suggestion accepted once its session shows as moved", async () => {
		const { client } = renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(useCloudSuggestionsStore.getState().visible).toHaveLength(1));
		const suggestion = useCloudSuggestionsStore.getState().visible[0];
		act(() => {
			useCloudSuggestionsStore.getState().markShown(suggestion, now);
			useCloudSuggestionsStore.getState().setPendingMove({ key: "plan_workers_strain:o1:", suggestion, surface: "orchestrator_chat", sessionIds: ["w1"], startedAt: Date.now() });
		});
		const moved: WorkspaceSummary[] = [{ id: "p1", name: "api", path: "/w", sessions: [orchestrator, { ...workers[0], movedTo: { orgId: "org-1", sessionId: "c1" } } as WorkspaceSession, workers[1], workers[2]] }];
		act(() => client.setQueryData(workspaceQueryKey, moved));
		await waitFor(() => expect(capture).toHaveBeenCalledWith("ao.renderer.cloud_suggestion_accepted", expect.objectContaining({ rule: "plan_workers_strain", result: "moved" })));
		expect(useCloudSuggestionsStore.getState().pendingMove).toBeUndefined();
		expect(useCloudSuggestionsStore.getState().history.open).toEqual({});
	});

	it("continues a card's accepted suggestion into the batch move once sign-in lands", async () => {
		env.status = "unauthenticated";
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		const suggestion = { ruleId: "plan_workers_strain", surface: "orchestrator_chat" as const, priority: 50, subjectSessionId: "o1", projectId: "p1", targetSessionIds: ["w1", "w2", "w3"], workers: 3, reason: {} };
		act(() => useCloudSuggestionsStore.getState().setSigningIn({ key: "plan_workers_strain:o1:", surface: "orchestrator_chat", startedAt: Date.now(), sessionIds: suggestion.targetSessionIds, suggestion }));
		act(() => env.setStatus("authenticated"));
		await waitFor(() => expect(useCloudSuggestionsStore.getState().batchMove?.sessionIds).toEqual(["w1", "w2", "w3"]));
		expect(useCloudSuggestionsStore.getState().batchMove?.suggestion).toEqual(suggestion);
		expect(useCloudSuggestionsStore.getState().signingIn).toBeUndefined();
	});

	it("continues into the move once a sign-in started from a suggestion lands", async () => {
		env.status = "unauthenticated";
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		act(() => useCloudSuggestionsStore.getState().setSigningIn({ key: "header:w1", surface: "session_header", startedAt: Date.now(), sessionIds: ["w1"] }));
		expect(useUiStore.getState().moveSessionTarget).toBeNull();
		act(() => env.setStatus("authenticated"));
		await waitFor(() => expect(useUiStore.getState().moveSessionTarget?.id).toBe("w1"));
		expect(useCloudSuggestionsStore.getState().signingIn).toBeUndefined();
	});

	it("offers Accept again when the person comes back without finishing the browser sign-in", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			env.status = "unauthenticated";
			renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
			act(() => useCloudSuggestionsStore.getState().setSigningIn({ key: "header:w1", surface: "session_header", startedAt: Date.now(), sessionIds: ["w1"] }));
			act(() => window.dispatchEvent(new Event("focus")));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(9_000);
			});
			expect(useCloudSuggestionsStore.getState().signingIn).toBeUndefined();
			// Left without coming back: the wait still ends with its window.
			act(() => useCloudSuggestionsStore.getState().setSigningIn({ key: "header:w2", surface: "session_header", startedAt: Date.now(), sessionIds: ["w2"] }));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);
			});
			expect(useCloudSuggestionsStore.getState().signingIn).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	// On macOS each reading runs vm_stat and sysctl in the main process, and the
	// host cycles every 10 s for as long as the app runs: it reads only while a
	// suggestion could show and a local session runs that one could move.
	it.each([
		{ name: "the user's switch is off", sessions: () => [orchestrator, ...workers], setup: () => useCloudSuggestionsStore.getState().setUserEnabled(false) },
		{ name: "Cloud is off in this app", sessions: () => [orchestrator, ...workers], setup: () => { env.cloudEnabled = false; } },
		{ name: "the server turned suggestions off", sessions: () => [orchestrator, ...workers], setup: () => { env.suggestionsEnabled = false; } },
		{ name: "no local session runs", sessions: () => [] as WorkspaceSession[], setup: () => undefined },
	])("does not read this computer's load when $name", async ({ sessions, setup }) => {
		setup();
		renderWithApp(<CloudSuggestionsHost />, sessions());
		await waitFor(() => expect(api.PUT).toHaveBeenCalled());
		expect(systemLoad.read).not.toHaveBeenCalled();
	});

	it("fails closed signed in when the control plane predates offering.cloudSuggestions", async () => {
		// Production before it sends the object: no suggestion with the client's
		// defaults, and advise says Cloud is unavailable.
		env.legacyOffering = true;
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers, workerSession("w4", { createdAt: recent })]);
		await waitFor(() => expect(lastReport()?.sessions.find((s) => s.sessionId === "o1")).toMatchObject({ wouldShow: false, blockedBy: "cloud_unavailable" }));
		expect(lastReport()?.config).toMatchObject({ enabled: false });
		expect(useCloudSuggestionsStore.getState().visible).toEqual([]);
		expect(systemLoad.read).not.toHaveBeenCalled();
	});

	it("signed out, suggests with the defaults as before", async () => {
		env.status = "unauthenticated";
		env.legacyOffering = true;
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers, workerSession("w4", { createdAt: recent })]);
		await waitFor(() => expect(useCloudSuggestionsStore.getState().visible.map((s) => s.ruleId)).toEqual(["plan_workers_strain"]));
		expect(useCloudSuggestionsStore.getState().signals.config).toMatchObject({ enabled: true, workersMin: 4 });
	});

	it("reads this computer's load while a suggestion could show", async () => {
		renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
		await waitFor(() => expect(systemLoad.read).toHaveBeenCalled());
	});

	it("drops an evaluation that an account switch overtook", async () => {
		// The account switched to has snoozed suggestions; the one before has not.
		const next = "https://cp.test|u2";
		window.localStorage.setItem(`ao.cloudSuggestions.history.v1:${next}`, JSON.stringify({ snoozedUntil: Date.now() + 86_400_000, shown: {}, handledRequests: [], open: {} }));
		vi.useFakeTimers({ shouldAdvanceTime: true });
		let shownAfterSwitch = false;
		const unsubscribe = useCloudSuggestionsStore.subscribe((state) => {
			if (state.scope === next && state.visible.length > 0) shownAfterSwitch = true;
		});
		try {
			renderWithApp(<CloudSuggestionsHost />, [orchestrator, ...workers]);
			await waitFor(() => expect(useCloudSuggestionsStore.getState().visible.map((s) => s.ruleId)).toEqual(["plan_workers_strain"]));
			// The next cycle's reading of this computer is slow; the account switches meanwhile.
			let release!: () => void;
			systemLoad.read.mockImplementationOnce(() => new Promise((resolve) => {
				release = () => resolve({ memory: { usedPct: env.memory, source: "pressure" }, onBattery: false, readAt: 0 });
			}));
			const reads = systemLoad.read.mock.calls.length;
			await act(async () => {
				await vi.advanceTimersByTimeAsync(10_500);
			});
			await waitFor(() => expect(systemLoad.read.mock.calls.length).toBe(reads + 1));
			act(() => useCloudSuggestionsStore.getState().setScope(next));
			await act(async () => {
				release();
				await vi.advanceTimersByTimeAsync(1_000);
			});
			// The evaluation that started for the other account never puts its suggestions on screen for this one.
			expect(shownAfterSwitch).toBe(false);
			expect(useCloudSuggestionsStore.getState().visible).toEqual([]);
		} finally {
			unsubscribe();
			vi.useRealTimers();
		}
	});
});

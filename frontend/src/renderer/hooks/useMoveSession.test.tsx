import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { MoveError, type MoveResult } from "../lib/host-move";
import { runMove, useMoveStore } from "../lib/move-runner";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { useMoveProject, useMoveSession } from "./useMoveSession";

const clients = vi.hoisted(() => ({}) as Record<string, unknown>);

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../lib/host-clients", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/host-clients")>(),
	// No client for an offline host.
	clientForSessionHost: (hostId?: string) => {
		const client = clients[hostId ?? "local"];
		if (!client) throw new Error(`Host ${hostId} is not connected`);
		return client;
	},
}));
vi.mock("../lib/move-runner", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/move-runner")>(),
	runMove: vi.fn(),
}));

afterEach(() => {
	useMoveStore.setState({ moves: {}, shown: {} });
	for (const host of Object.keys(clients)) delete clients[host];
	vi.mocked(runMove).mockReset();
});

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

it("says an offline destination is not reachable and leaves an unfinished move as it was", () => {
	clients.local = {};
	const showGlobalToast = vi.fn();
	useUiStore.setState({ showGlobalToast });
	const failed = { phase: "failed" as const, targetHostId: "host-b", targetProjectId: "web", targetLabel: "MacBook B", error: new MoveError("MacBook B is not reachable", "receive", false, "RECEIVE_UNCONFIRMED", "tr1") };
	useMoveStore.setState({ moves: { "local:web-3": failed }, shown: {} });
	const session = { id: "web-3", title: "Osprey notes", workspaceId: "web" } as WorkspaceSession;
	const { result } = renderHook(() => useMoveSession(session), { wrapper });

	result.current?.retry();

	expect(showGlobalToast).toHaveBeenCalledWith("Couldn't move Osprey notes", "MacBook B is not reachable", "error");
	expect(useMoveStore.getState().moves["local:web-3"]).toEqual(failed);
});

it("still says what stayed behind once a failed last step is retried", async () => {
	clients.local = { POST: vi.fn(async () => ({ data: {} })) };
	const showGlobalToast = vi.fn();
	useUiStore.setState({ showGlobalToast });
	const stayed = "Its artifact files (3) stayed on MacBook A. Open them there from the archived session.";
	const done = { sessionId: "web-9", transferId: "tr1", resumed: true, committed: false, commitError: "no answer", warnings: [stayed], destination: {} } as unknown as MoveResult;
	useMoveStore.setState({ moves: { "local:web-3": { phase: "done", targetHostId: "host-b", targetProjectId: "web", targetLabel: "MacBook B", result: done } as never }, shown: {} });
	const { result } = renderHook(() => useMoveSession({ id: "web-3", title: "Osprey notes", workspaceId: "web" } as WorkspaceSession), { wrapper });

	await result.current?.retryCommit();

	expect(showGlobalToast).toHaveBeenCalledWith("Moved to MacBook B", stayed, expect.objectContaining({ tone: "success", durationMs: 0 }));
	expect(useMoveStore.getState().moves["local:web-3"]).toBeUndefined();
});

type Live = { id: string; displayName: string; kind?: string };

/**
 * One computer's project: its intake setting, its live sessions, and a log of
 * intake writes as "<id> on|off". put "refused" fails a write; "lost" saves it
 * and then fails, as when the answer is lost.
 */
function host(id: string, enabled: boolean, log: string[], options: { put?: "refused" | "lost"; sessions?: Live[] } = {}) {
	const state = { enabled, moveHostId: undefined as string | undefined, moveProjectId: undefined as string | undefined, sessions: options.sessions ?? [] };
	const client = {
		GET: async (path: string) => path === "/api/v1/sessions"
			? { data: { sessions: state.sessions.map((session) => ({ ...session, status: "working", harness: "claude-code", createdAt: "2026-11-30T00:00:00Z", updatedAt: "2026-11-30T00:00:00Z" })) } }
			: { data: { status: "ok", project: { id, name: "Web", config: { trackerIntake: { enabled: state.enabled, label: "ao", moveHostId: state.moveHostId, moveProjectId: state.moveProjectId } } } } },
		PUT: async (_path: string, init: { body: { displayName: string; config: { trackerIntake: { enabled: boolean } } } }) => {
			const on = init.body.config.trackerIntake.enabled;
			log.push(`${id} ${on ? "on" : "off"} ${init.body.displayName}`);
			if (options.put !== "refused") Object.assign(state, init.body.config.trackerIntake);
			return options.put ? { error: { code: "HOST_UNREACHABLE", message: "no answer" } } : {};
		},
	};
	return { client, state };
}

const web = { id: "web", name: "Web", sessions: [] } as unknown as WorkspaceSummary;
const target = { hostId: "host-b", projectId: "web-b", label: "MacBook B" };
const live = (): Live[] => [
	{ id: "web-1", displayName: "Heron" },
	{ id: "web-orchestrator", displayName: "Orchestrator", kind: "orchestrator" },
	{ id: "web-2", displayName: "Kestrel" },
];

/** Each move that succeeds ends the session on the source, as committing does. */
function moveAll(source: ReturnType<typeof host>, log: string[], options: { failOn?: string; warnOn?: string; after?: (id: string) => void } = {}) {
	const showGlobalToast = vi.fn();
	useUiStore.setState({ showGlobalToast });
	vi.mocked(runMove).mockImplementation(async (_key, input, run) => {
		const id = input.source.sessionId;
		log.push(`move ${id}`);
		if (id === options.failOn) return run?.onFail?.(new MoveError("Claude isn't signed in on MacBook B.", "prepare", true));
		source.state.sessions = source.state.sessions.filter((session) => session.id !== id);
		options.after?.(id);
		run?.onDone?.({ committed: true, warnings: id === options.warnOn ? ["Not sent: fix the login"] : [] } as unknown as MoveResult);
	});
	const { result } = renderHook(() => useMoveProject(), { wrapper });
	return { run: result.current, showGlobalToast };
}

it("moves the orchestrator first, stops at the first session that does not move, and runs intake here again", async () => {
	const log: string[] = [];
	const source = host("web", true, log, { sessions: live() });
	clients.local = source.client;
	clients["host-b"] = host("web-b", false, log).client;
	const { run, showGlobalToast } = moveAll(source, log, { failOn: "web-1" });

	await run(web, target);

	expect(log).toEqual(["web off Web", "move web-orchestrator", "move web-1", "web on Web"]);
	expect(showGlobalToast).toHaveBeenCalledWith("Moved 1 of 3, then stopped", "\"Heron\" did not move: Claude isn't signed in on MacBook B.", expect.objectContaining({ tone: "error" }));
});

it("pauses intake here first, moves a worker that started meanwhile, then turns intake on at the destination", async () => {
	const log: string[] = [];
	const source = host("web", true, log, { sessions: live() });
	clients.local = source.client;
	clients["host-b"] = host("web-b", false, log).client;
	// An intake poll that read the setting before the pause starts a worker during the move.
	const { run, showGlobalToast } = moveAll(source, log, {
		after: (id) => id === "web-orchestrator" && source.state.sessions.push({ id: "web-3", displayName: "Plover" }),
	});

	await run(web, target);

	expect(log).toEqual(["web off Web", "move web-orchestrator", "move web-1", "move web-2", "move web-3", "web-b on Web", "web off Web"]);
	expect(showGlobalToast).toHaveBeenCalledWith("Moved Web to MacBook B", "Issue intake now runs on MacBook B.", "success");
});

it("keeps what a session could not take along on screen when the project moved or stopped", async () => {
	for (const failOn of [undefined, "web-1"]) {
		const log: string[] = [];
		const source = host("web", false, log, { sessions: live() });
		clients.local = source.client;
		clients["host-b"] = host("web-b", false, log).client;
		const { run, showGlobalToast } = moveAll(source, log, { warnOn: "web-orchestrator", failOn });

		await run(web, target);

		expect(showGlobalToast).toHaveBeenCalledTimes(1);
		expect(showGlobalToast).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("Not sent: fix the login"), expect.objectContaining({ durationMs: 0, dismissible: true }));
	}
});

it("moves nothing when intake cannot be turned off here", async () => {
	const log: string[] = [];
	const source = host("web", true, log, { put: "refused", sessions: live() });
	clients.local = source.client;
	clients["host-b"] = host("web-b", false, log).client;
	const { run, showGlobalToast } = moveAll(source, log);

	await run(web, target);

	expect(log).toEqual(["web off Web"]);
	expect(showGlobalToast).toHaveBeenCalledWith("Web did not finish moving", "Issue intake could not be turned off on This computer, so no session moved.", expect.objectContaining({ tone: "error" }));
});

it("runs intake here again only when the destination is known to have it off", async () => {
	for (const put of ["refused", "lost"] as const) {
		const log: string[] = [];
		const source = host("web", true, log, { sessions: live() });
		clients.local = source.client;
		clients["host-b"] = host("web-b", false, log, { put }).client;
		const { run, showGlobalToast } = moveAll(source, log);

		await run(web, target);

		// A lost answer to a write that landed leaves intake on at the destination only.
		expect(log.slice(-2)).toEqual(put === "refused" ? ["web-b on Web", "web on Web"] : ["web-b on Web", "web off Web"]);
		expect(source.state.enabled).toBe(put === "refused");
		expect(showGlobalToast).toHaveBeenLastCalledWith("Moved Web to MacBook B", put === "refused" ? "Issue intake was not moved. Check it in project settings here and on MacBook B." : "Issue intake now runs on MacBook B.", put === "refused" ? "error" : "success");
	}
});

it("reports a source computer that goes offline as the session that did not move", async () => {
	const log: string[] = [];
	const source = host("web", false, log, { sessions: live() });
	clients["host-a"] = source.client;
	clients["host-b"] = host("web-b", false, log).client;
	const { run, showGlobalToast } = moveAll(source, log, { after: () => delete clients["host-a"] });

	await run({ ...web, hostId: "host-a" } as WorkspaceSummary, target);

	expect(log).toEqual(["move web-orchestrator"]);
	expect(showGlobalToast).toHaveBeenCalledWith("Moved 1 of 3, then stopped", expect.stringMatching(/^"Heron" did not move: .+ is not reachable$/), expect.objectContaining({ tone: "error" }));
});

it("resumes a paused handoff only for its saved destination after a restart", async () => {
	const log: string[] = [];
	const source = host("web", true, log, { put: "lost" });
	clients.local = source.client;
	const destination = host("web-b", false, log);
	clients["host-b"] = destination.client;
	await moveAll(source, log).run(web, target);
	expect(source.state).toMatchObject({ enabled: false, moveHostId: "host-b", moveProjectId: "web-b" });

	const reopened = host("web", false, log);
	Object.assign(reopened.state, source.state);
	clients.local = reopened.client;
	await moveAll(reopened, log).run(web, { ...target, projectId: "other" });
	expect(log).toEqual(["web off Web"]);
	await moveAll(reopened, log).run(web, target);
	expect(destination.state.enabled).toBe(true);
	expect(reopened.state.enabled).toBe(false);
	expect(reopened.state.moveHostId).toBeUndefined();
});

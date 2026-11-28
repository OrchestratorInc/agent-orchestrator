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

/** A project whose intake writes land in log as "<id> on|off"; refuse fails them. */
const project = (id: string, enabled: boolean, log: string[], refuse = false) => ({
	GET: async () => ({ data: { status: "ok", project: { id, name: "Web", config: { trackerIntake: { enabled, labels: ["ao"] } } } } }),
	PUT: async (_path: string, init: { body: { displayName: string; config: { trackerIntake: { enabled: boolean; labels: string[] } } } }) => {
		const intake = init.body.config.trackerIntake;
		log.push(`${id} ${intake.enabled ? "on" : "off"} ${intake.labels.join(",")} ${init.body.displayName}`);
		return refuse ? { error: { code: "INVALID_CONFIG", message: "refused" } } : {};
	},
});

const web = {
	id: "web",
	name: "Web",
	sessions: [
		{ id: "web-1", title: "Heron", workspaceId: "web" },
		{ id: "web-orchestrator", title: "Orchestrator", workspaceId: "web", kind: "orchestrator" },
		{ id: "web-2", title: "Kestrel", workspaceId: "web" },
		{ id: "web-0", title: "Finished", workspaceId: "web", isTerminated: true },
	],
} as WorkspaceSummary;
const target = { hostId: "host-b", projectId: "web-b", label: "MacBook B" };

function moveAll(log: string[], failOn?: string) {
	const showGlobalToast = vi.fn();
	useUiStore.setState({ showGlobalToast });
	vi.mocked(runMove).mockImplementation(async (_key, input, options) => {
		log.push(`move ${input.source.sessionId}`);
		if (input.source.sessionId === failOn) options?.onFail?.(new MoveError("Claude isn't signed in on MacBook B.", "prepare", true));
		else options?.onDone?.({ committed: true } as MoveResult);
	});
	const { result } = renderHook(() => useMoveProject(), { wrapper });
	return { run: result.current, showGlobalToast };
}

it("moves the orchestrator first, stops at the first session that does not move, and runs intake here again", async () => {
	const log: string[] = [];
	clients.local = project("web", true, log);
	clients["host-b"] = project("web-b", false, log);
	const { run, showGlobalToast } = moveAll(log, "web-1");

	await run(web, target);

	expect(log).toEqual(["web off ao Web", "move web-orchestrator", "move web-1", "web on ao Web"]);
	expect(showGlobalToast).toHaveBeenCalledWith("Moved 1 of 3, then stopped", "\"Heron\" did not move: Claude isn't signed in on MacBook B.", expect.objectContaining({ tone: "error" }));
});

it("pauses issue intake here before moving and turns it on at the destination after", async () => {
	const log: string[] = [];
	clients.local = project("web", true, log);
	clients["host-b"] = project("web-b", false, log);
	const { run, showGlobalToast } = moveAll(log);

	await run(web, target);

	expect(log).toEqual(["web off ao Web", "move web-orchestrator", "move web-1", "move web-2", "web-b on ao Web"]);
	expect(showGlobalToast).toHaveBeenCalledWith("Moved Web to MacBook B", "Issue intake now runs on MacBook B.", "success");
});

it("runs intake here again when the destination refuses it", async () => {
	const log: string[] = [];
	clients.local = project("web", true, log);
	clients["host-b"] = project("web-b", false, log, true);
	const { run, showGlobalToast } = moveAll(log);

	await run(web, target);

	expect(log.slice(-2)).toEqual(["web-b on ao Web", "web on ao Web"]);
	expect(showGlobalToast).toHaveBeenCalledWith("Moved Web to MacBook B", "Issue intake was not moved. Check it in project settings here and on MacBook B.", "error");
});

it("reports a source computer that went offline as the session that did not move", async () => {
	const log: string[] = [];
	clients["host-b"] = project("web-b", false, log);
	const { run, showGlobalToast } = moveAll(log);
	const remote = { ...web, hostId: "host-a", sessions: web.sessions.map((session) => ({ ...session, hostId: "host-a" })) } as WorkspaceSummary;

	await run(remote, target);

	expect(log).toEqual([]);
	expect(showGlobalToast).toHaveBeenCalledWith("Moved 0 of 3, then stopped", expect.stringMatching(/^"Orchestrator" did not move: .+ is not reachable$/), expect.objectContaining({ tone: "error" }));
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as renderView, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoveError } from "../lib/host-move";
import { useMoveStore, type MoveState } from "../lib/move-runner";
import { useUiStore } from "../stores/ui-store";
import { MoveBanner } from "./MoveBanner";

const actions = vi.hoisted(() => ({
	key: "local:web-3",
	start: vi.fn(),
	follow: vi.fn(),
	choose: vi.fn(),
	retry: vi.fn(),
	retryCommit: vi.fn(async () => {}),
	keepHere: vi.fn(async (_transferId?: string) => {}),
	dismiss: vi.fn(),
}));
const moves = vi.hoisted(() => ({
	targets: [] as { hostId: string; projectId: string; label: string; projectName: string }[],
	project: vi.fn(async () => {}),
	hostMove: null as unknown,
	movedTo: null as unknown,
	request: null as null | { host?: string; reason?: string },
	cleared: vi.fn(),
}));
vi.mock("../hooks/useMoveSession", () => ({
	useMoveSession: () => actions,
	useMoveTargets: () => ({ targets: moves.targets, settled: true }),
	useMoveProject: () => moves.project,
}));
vi.mock("../lib/host-clients", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/host-clients")>(),
	clientForSessionHost: () => ({
		GET: async (path: string) => path.endsWith("/move") ? (moves.hostMove ? { data: { move: moves.hostMove } } : { error: { code: "NO_MOVE" } })
			: path.endsWith("/transfer") ? { data: { movedTo: moves.movedTo ?? undefined } }
			: (moves.request ? { data: { request: moves.request } } : { error: { code: "NO_MOVE_REQUEST" } }),
		DELETE: async () => {
			moves.cleared();
			return {};
		},
	}),
}));

const render = (view: ReactElement) => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return renderView(view, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
};

const session = { id: "web-3", title: "Osprey notes", workspaceId: "web" } as never;
const base = { targetHostId: "host-b", targetProjectId: "web", targetLabel: "MacBook B", title: "Osprey notes" };
const setMove = (move: Partial<MoveState>) => useMoveStore.setState({ moves: { "local:web-3": { ...base, phase: "moving", ...move } as MoveState }, shown: {} });

describe("MoveBanner", () => {
	afterEach(() => {
		useUiStore.setState({ developerMode: false });
		useMoveStore.setState({ moves: {}, shown: {} });
		vi.clearAllMocks();
		moves.targets = [];
		moves.request = null;
		moves.hostMove = null;
		moves.movedTo = null;
	});

	it("shows a move the agent started, and waits for the user's answer", async () => {
		moves.hostMove = { state: "waiting", transferId: "tr-agent", destination: { hostId: "host-b", label: "MacBook B", projectId: "web", sessionId: "" } };
		const asking = { id: "web-3", title: "Osprey notes", workspaceId: "web", mode: "chat", activity: { state: "waiting_input" } } as never;
		render(<MoveBanner session={asking} />);
		await waitFor(() => expect(actions.follow).toHaveBeenCalledWith(moves.hostMove, "host-b"));
		act(() => setMove({ phase: "waiting" }));
		expect(screen.getByRole("status")).toHaveTextContent("Moving to MacBook B · The agent is waiting for your answer");
		expect(screen.getByRole("button", { name: "Cancel move" })).toBeInTheDocument();
	});

	it("keeps following a move that already ended its session here", async () => {
		moves.hostMove = { state: "moving", step: "commit", transferId: "tr-ending", destination: { hostId: "host-b", label: "MacBook B", projectId: "web", sessionId: "" } };
		render(<MoveBanner session={{ id: "web-3", title: "Osprey notes", workspaceId: "web", status: "terminated", isTerminated: true } as never} />);
		await waitFor(() => expect(actions.follow).toHaveBeenCalledWith(moves.hostMove, "host-b"));
	});

	it("drops an earlier failure once the session has moved", async () => {
		moves.movedTo = { transferId: "tr1", hostId: "host-b", label: "MacBook B", projectId: "web", sessionId: "web-9" };
		setMove({ phase: "failed", error: new MoveError("This session is already moving.", "prepare", true, "SESSION_MOVING") });
		render(<MoveBanner session={{ id: "web-3", title: "Osprey notes", workspaceId: "web", status: "terminated", isTerminated: true } as never} />);
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
		expect(useMoveStore.getState().moves["local:web-3"]).toBeUndefined();
	});

	it("offers the agent's ask on the computer it named, and moves after the turn", async () => {
		useUiStore.setState({ developerMode: true });
		const studio = { hostId: "host-a", projectId: "web", label: "Studio", projectName: "Web" };
		const macbook = { hostId: "host-b", projectId: "web", label: "MacBook B", projectName: "Web" };
		moves.targets = [studio, macbook];
		moves.request = { host: "macbook b", reason: "Leaving for the day" };
		render(<MoveBanner session={{ id: "web-3", title: "Osprey notes", workspaceId: "web", activity: { state: "active" } } as never} />);

		expect(await screen.findByText("The agent asks to move this session to another computer")).toBeInTheDocument();
		expect(screen.getByText(/Leaving for the day/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Move to MacBook B" }));
		expect(actions.start).toHaveBeenCalledWith(macbook, { afterTurn: true });
		await waitFor(() => expect(moves.cleared).toHaveBeenCalled());
		expect(screen.queryByText(/asks to move/)).not.toBeInTheDocument();
	});

	it("closes the agent's ask with Not now and moves nothing", async () => {
		moves.targets = [{ hostId: "host-b", projectId: "web", label: "MacBook B", projectName: "Web" }];
		useUiStore.setState({ developerMode: true });
		moves.request = { reason: "" };
		render(<MoveBanner session={session} />);

		const dismiss = await screen.findByRole("button", { name: "Not now" });
		act(() => useUiStore.setState({ developerMode: false }));
		expect(dismiss).not.toBeInTheDocument();
		act(() => useUiStore.setState({ developerMode: true }));
		fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
		await waitFor(() => expect(moves.cleared).toHaveBeenCalled());
		expect(actions.start).not.toHaveBeenCalled();
	});

	it("moves the whole project when the orchestrator asks", async () => {
		const macbook = { hostId: "host-b", projectId: "web", label: "MacBook B", projectName: "Web" };
		moves.targets = [macbook];
		useUiStore.setState({ developerMode: true });
		moves.request = {};
		render(<MoveBanner session={{ id: "web-orchestrator", title: "Orchestrator", workspaceId: "web", kind: "orchestrator", workspaceName: "Web" } as never} />);

		expect(await screen.findByText("The orchestrator asks to move Web to another computer")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Move to MacBook B" }));
		expect(moves.project).toHaveBeenCalledWith(expect.objectContaining({ id: "web", name: "Web" }), macbook);
		expect(actions.start).not.toHaveBeenCalled();
	});

	it("asks when to move a session that is mid-turn", () => {
		setMove({ phase: "asking" });
		render(<MoveBanner session={session} />);
		expect(screen.getByText("The agent is working on a turn")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Move after this turn" }));
		expect(actions.retry).toHaveBeenCalledWith({ afterTurn: true });
		fireEvent.click(screen.getByRole("button", { name: "Stop turn and move" }));
		expect(actions.retry).toHaveBeenCalledWith({ stopTurn: true });
	});

	it("shows the step and counts itself as shown", () => {
		setMove({ step: "copy" });
		const view = render(<MoveBanner session={session} />);
		expect(screen.getByText("Moving to MacBook B")).toBeInTheDocument();
		expect(screen.getByText(/Copying the work/)).toBeInTheDocument();
		expect(useMoveStore.getState().shown["local:web-3"]).toBe(1);
		view.unmount();
		expect(useMoveStore.getState().shown["local:web-3"]).toBe(0);
	});

	it("offers Keep it here and Retry when the destination stopped answering", async () => {
		setMove({ phase: "failed", error: new MoveError("MacBook B is not reachable", "receive", false, "RECEIVE_UNCONFIRMED", "tr1") });
		render(<MoveBanner session={session} />);
		expect(screen.getByRole("alert")).toHaveTextContent("MacBook B stopped answering");
		fireEvent.click(screen.getByRole("button", { name: "Keep it here" }));
		expect(actions.keepHere).toHaveBeenCalledWith("tr1");
		const retry = screen.getByRole("button", { name: "Retry" });
		expect(retry).toBeDisabled();
		await waitFor(() => expect(retry).toBeEnabled());
		fireEvent.click(retry);
		expect(actions.retry).toHaveBeenCalled();
	});

	it("offers no Retry for a refusal the same move cannot get past", () => {
		setMove({ phase: "failed", error: new MoveError("the session is on the default branch", "prepare", true, "TRANSFER_DEFAULT_BRANCH") });
		render(<MoveBanner session={session} />);
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(actions.dismiss).toHaveBeenCalled();
	});
});

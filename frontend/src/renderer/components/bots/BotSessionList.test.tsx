import { act, fireEvent, render as renderRaw, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate, router, readAhead } = vi.hoisted(() => ({
	navigate: vi.fn(),
	router: { state: { location: { pathname: "/orchestrators/p" } } },
	readAhead: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate, useRouter: () => router }));
vi.mock("../../lib/bot-navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/bot-navigation")>()), readBotSessionAhead: readAhead }));
const killWorker = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useWorkerActions", () => ({
	useWorkerActions: () => ({ sendMessage: { mutate: vi.fn(), isPending: false }, kill: { mutate: killWorker, isPending: false } }),
}));
const archiveSession = vi.hoisted(() => vi.fn());
const together = vi.hoisted(() => ({ on: false }));
vi.mock("../../hooks/useOrchestratorPlaces", () => ({ useProjectComputers: () => together.on }));
vi.mock("../../hooks/useTerminateSession", () => ({ useTerminateSession: () => ({ mutate: archiveSession }) }));

import { OpenSessionInPanel } from "../../lib/bot-navigation";
import { NO_WORKER_FILTERS, type WorkerFilters } from "../../lib/worker-groups";
import { resetWorkerListOptionsForTests, setSessionListSort } from "../../lib/worker-list-options";
import type { WorkspaceSession } from "../../types/workspace";
import { TooltipProvider } from "../ui/tooltip";
import { publishSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { BotSessionList } from "./BotSessionList";
import { type BotOps, BotOpsProvider } from "./bot-ops";

const session = (over: Partial<WorkspaceSession>) => ({
	id: "w1",
	workspaceId: "p",
	workspaceName: "p",
	kind: "worker",
	title: "Fix login",
	displayStatus: "Working",
	status: "working",
	provider: "claude-code",
	updatedAt: "2026-12-09T00:00:00Z",
	prs: [],
	...over,
}) as WorkspaceSession;

/** The list reads its sessions from the bot's operations, whatever the bot is. */
function show(sessions: WorkspaceSession[] | undefined, filters?: WorkerFilters) {
	const ops = { sessions: { data: sessions, isLoading: false, failed: false } } as unknown as BotOps;
	const ui: ReactElement = <BotOpsProvider ops={ops}><BotSessionList filters={filters} onFilters={() => {}} /></BotOpsProvider>;
	return renderRaw(<QueryClientProvider client={new QueryClient()}><TooltipProvider>{ui}</TooltipProvider></QueryClientProvider>);
}

describe("BotSessionList", () => {
	beforeEach(() => {
		navigate.mockReset();
		router.state.location.pathname = "/orchestrators/p";
		readAhead.mockReset().mockResolvedValue(undefined);
		killWorker.mockReset();
		archiveSession.mockReset();
		window.localStorage.clear();
		resetWorkerListOptionsForTests();
	});

	it("shows each session the bot started with its derived status, and opens one", async () => {
		show([session({}), session({ id: "w2", title: "Bump deps", displayStatus: "Mergeable", status: "mergeable" })]);
		expect(screen.getByText("Fix login")).toBeInTheDocument();
		expect(screen.getByText("Working")).toBeInTheDocument();
		expect(screen.getByText("Mergeable")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /^Bump deps/ }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "w2" } }));
	});

	it("names Cloud and a remote host by its own name, and says nothing for this computer", () => {
		together.on = true;
		publishSavedRemoteHosts([{ hostId: "h1", label: "Studio", status: "connected" }]);
		try {
			show([session({}), session({ id: "w2", title: "Bump deps", cloud: { orgId: "o", projectId: "p" } as WorkspaceSession["cloud"] }), session({ id: "w3", title: "Render", hostId: "h1" })]);
			expect(screen.getAllByRole("listitem").map((row) => row.querySelector("[data-place-badge]")?.textContent)).toEqual([undefined, "Cloud", "Studio"]);
		} finally {
			together.on = false;
			publishSavedRemoteHosts([]);
		}
	});

	it("opens a session in the page's right sidebar when it can show there, and on its own page when it can't", async () => {
		const openInPanel = vi.fn((sessionId: string) => sessionId === "w1");
		const ops = { sessions: { data: [session({}), session({ id: "w2", title: "Bump deps" })], isLoading: false, failed: false } } as unknown as BotOps;
		renderRaw(
			<QueryClientProvider client={new QueryClient()}>
				<TooltipProvider>
					<OpenSessionInPanel.Provider value={openInPanel}>
						<BotOpsProvider ops={ops}><BotSessionList /></BotOpsProvider>
					</OpenSessionInPanel.Provider>
				</TooltipProvider>
			</QueryClientProvider>,
		);
		await userEvent.click(screen.getByRole("button", { name: /^Fix login/ }));
		expect(openInPanel).toHaveBeenCalledWith("w1");
		expect(readAhead).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: /^Bump deps/ }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "w2" } }));
		expect(navigate).toHaveBeenCalledTimes(1);
		openInPanel.mockClear();
		fireEvent.click(screen.getByRole("button", { name: /^Fix login/ }), { metaKey: true, ctrlKey: true });
		expect(openInPanel).not.toHaveBeenCalled();
		await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "w1" } }));
	});

	it("lists five sessions, then Show more for the rest and Show less to hide them", async () => {
		show(Array.from({ length: 7 }, (_, index) => session({ id: `w${index}`, title: `Task ${index}` })));
		expect(screen.getAllByRole("button", { name: /^Task / })).toHaveLength(5);
		await userEvent.click(screen.getByRole("button", { name: "Show more" }));
		expect(screen.getAllByRole("button", { name: /^Task / })).toHaveLength(7);
		await userEvent.click(screen.getByRole("button", { name: "Show less" }));
		expect(screen.getAllByRole("button", { name: /^Task / })).toHaveLength(5);
	});

	it("has no Show more with five sessions or fewer", () => {
		show(Array.from({ length: 5 }, (_, index) => session({ id: `w${index}`, title: `Task ${index}` })));
		expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
	});

	it("keeps the bot on screen until the session's chat is read, then opens it", async () => {
		let finish = () => {};
		readAhead.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
		show([session({})]);
		await userEvent.click(screen.getByRole("button", { name: /^Fix login/ }));
		expect(readAhead).toHaveBeenCalledWith(expect.anything(), "w1", expect.objectContaining({ id: "w1" }));
		expect(navigate).not.toHaveBeenCalled();
		finish();
		await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "w1" } }));
	});

	it("opens only the last session clicked, even when an earlier click's read finishes later", async () => {
		let finishFirst = () => {};
		readAhead.mockReturnValueOnce(new Promise<void>((resolve) => (finishFirst = resolve))).mockResolvedValueOnce(undefined);
		show([session({}), session({ id: "w2", title: "Bump deps" })]);
		await userEvent.click(screen.getByRole("button", { name: /^Fix login/ }));
		await userEvent.click(screen.getByRole("button", { name: /^Bump deps/ }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "w2" } }));
		finishFirst();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(navigate).toHaveBeenCalledTimes(1);
	});

	it("opens nothing when the user went elsewhere, or the list went away, before the chat was read", async () => {
		let finish = () => {};
		readAhead.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
		const { unmount } = show([session({})]);
		await userEvent.click(screen.getByRole("button", { name: /^Fix login/ }));
		router.state.location.pathname = "/orchestrators/other";
		unmount();
		finish();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(navigate).not.toHaveBeenCalled();
	});

	it("opens a self-hosted orchestrator's worker on its host, never on this machine", async () => {
		show([session({ hostId: "box-b" })]);
		await userEvent.click(screen.getByRole("button", { name: /^Fix login/ }));
		expect(navigate).toHaveBeenCalledWith({ to: "/host/$hostId/session/$sessionId", params: { hostId: "box-b", sessionId: "w1" } });
		// This machine's daemon has no such session to read ahead.
		expect(readAhead).not.toHaveBeenCalled();
	});

	it("keeps only the sessions the panel's filter allows, and says when none are left", () => {
		const pr = { url: "https://github.com/acme/app/pull/7", number: 7, state: "open" } as NonNullable<WorkspaceSession["prs"]>[number];
		const onlyPrs = { ...NO_WORKER_FILTERS, hasPullRequest: true };
		const view = show([session({}), session({ id: "w2", title: "Bump deps", prs: [pr] })], onlyPrs);
		expect(screen.getByRole("button", { name: /^Bump deps/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^Fix login/ })).toBeNull();
		view.unmount();

		show([session({})], onlyPrs);
		expect(screen.getByText("This worker has no pull request.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Show the worker" })).toBeInTheDocument();
	});

	it("is newest first until another order is picked in View", () => {
		show([
			session({ id: "w1", title: "Zebra", updatedAt: "2026-12-09T02:00:00Z" }),
			session({ id: "w2", title: "Apple", updatedAt: "2026-12-09T01:00:00Z" }),
		]);
		const titles = () => screen.getAllByRole("button", { name: /^(Zebra|Apple)/ }).map((row) => row.textContent?.match(/Zebra|Apple/)?.[0]);
		expect(titles()).toEqual(["Zebra", "Apple"]);
		act(() => setSessionListSort("name"));
		expect(titles()).toEqual(["Apple", "Zebra"]);
	});

	it("kills a Cloud session from its row only after a confirmation", async () => {
		show([session({ id: "c1", title: "Cloud task", cloud: { orgId: "org" } as WorkspaceSession["cloud"] })]);
		await userEvent.click(screen.getByRole("button", { name: "Actions for Cloud task" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Kill worker…" }));
		expect(killWorker).not.toHaveBeenCalled();
		await userEvent.click(await screen.findByRole("button", { name: "Kill worker" }));
		expect(killWorker).toHaveBeenCalledWith(expect.objectContaining({ id: "c1" }), expect.anything());
	});

	it("archives a local session from its row only after a confirmation, and never through the control plane", async () => {
		show([session({ id: "l1", title: "Local task" })]);
		await userEvent.click(screen.getByRole("button", { name: "Actions for Local task" }));
		expect(screen.queryByRole("menuitem", { name: "Kill worker…" })).toBeNull();
		await userEvent.click(await screen.findByRole("menuitem", { name: "Archive session" }));
		expect(archiveSession).not.toHaveBeenCalled();
		await userEvent.click(await screen.findByRole("button", { name: "Confirm, archive session" }));
		expect(archiveSession).toHaveBeenCalledWith(expect.objectContaining({ id: "l1", deleteArtifacts: false }));
		expect(killWorker).not.toHaveBeenCalled();
	});

	it("says when there are none", () => {
		show([]);
		expect(screen.getByText("No workers yet.")).toBeInTheDocument();
	});
});

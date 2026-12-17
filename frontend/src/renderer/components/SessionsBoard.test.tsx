import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";
import { toKanbanColumn } from "@aoagents/product-ui";
import { appI18n } from "../i18n";

// Instant motion updates so height tweens do not leave tests waiting on timers.
vi.mock("motion/react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("motion/react")>();
	return {
		...actual,
		AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
	};
});

const {
	appMemoryMock,
	sessionMemoryMock,
	navigateMock,
	notificationShowMock,
	postMock,
	getMock,
	patchMock,
	workspaceQueryMock,
	cloudProjectsMock,
	spawnCloudOrchestratorMock,
	offeringMock,
	participantsMock,
	shareDialogMock,
	routerListeners,
	fakeRouter,
} = vi.hoisted(() => {
	// Stands in for the router's onBeforeNavigate events, which the archive host follows.
	const listeners = new Set<(event: { pathChanged: boolean }) => void>();
	return {
		routerListeners: listeners,
		fakeRouter: {
			subscribe: (_type: string, listener: (event: { pathChanged: boolean }) => void) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
		},
		appMemoryMock: vi.fn(),
		sessionMemoryMock: vi.fn(),
		navigateMock: vi.fn(),
		notificationShowMock: vi.fn(),
		postMock: vi.fn(),
		getMock: vi.fn(),
		patchMock: vi.fn(),
		workspaceQueryMock: vi.fn(),
		cloudProjectsMock: vi.fn((): { id: string; config?: object }[] | undefined => undefined),
		spawnCloudOrchestratorMock: vi.fn(),
		offeringMock: vi.fn((): Record<string, unknown> => ({ defaultProvider: "coder" })),
		participantsMock: vi.fn((): ReadonlyMap<string, unknown[]> => new Map()),
		shareDialogMock: vi.fn(),
	};
});

vi.mock("../lib/cloud-orchestrator", () => ({ spawnCloudOrchestrator: spawnCloudOrchestratorMock }));

vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => offeringMock() }));
vi.mock("../hooks/useSessionParticipants", () => ({ useSessionParticipants: () => participantsMock() }));
vi.mock("../hooks/useTeamsEnabled", () => ({ useTeamsEnabled: () => true }));
vi.mock("./ShareSessionDialog", () => ({
	ShareSessionDialog: (props: { open: boolean; sessionId?: string; sessionName?: string; projectName?: string; orgId: string; projectId: string; viewOnly?: boolean }) => {
		shareDialogMock(props);
		return props.open ? (
			<div role="dialog" aria-label="Share dialog" data-session={props.sessionId ?? ""} data-session-name={props.sessionName ?? ""} data-project-name={props.projectName ?? ""} data-org={props.orgId} data-project={props.projectId} data-view-only={String(Boolean(props.viewOnly))} />
		) : null;
	},
}));


vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigateMock,
	useRouter: () => fakeRouter,
}));

vi.mock("../hooks/useWorkspaceQuery", () => ({
	workspaceQueryKey: ["workspaces"],
	remoteWorkspaceQueryKey: (hostId: string) => ["remote-workspaces", hostId],
	workspaceQueryKeyForHost: (hostId?: string) => hostId ? ["remote-workspaces", hostId] : ["workspaces"],
	cloudSessionsQueryKey: ["cloud-sessions"],
	useWorkspaceQuery: workspaceQueryMock,
	useRemoteWorkspaces: () => ({ data: [], loadedProjectHostIds: [], failedHostIds: [] }),
	useRemoteProjectQuery: () => ({ data: undefined, isError: false, isSuccess: false }),
	useRemoteHostWorkspacesQuery: () => ({ data: undefined, isError: false, isSuccess: false }),
	useCloudProjectsQuery: () => ({ data: cloudProjectsMock() }),
	useWorkspaceScope: (projectId?: string) => {
		const query = workspaceQueryMock();
		return {
			...query,
			data: { project: query.data?.find((workspace: WorkspaceSummary) => workspace.id === projectId) },
		};
	},
}));

vi.mock("./ProjectImportOffer", () => ({ ProjectImportOffer: () => null }));

vi.mock("./SessionTopbarActions", async (importOriginal) => ({ ...(await importOriginal<typeof import("./SessionTopbarActions")>()), SessionTopbarActions: () => null }));

vi.mock("../hooks/useSessionMemory", async (importOriginal) => {
	const { pressureState } = await import("@aoagents/product-ui");
	return {
		...(await importOriginal<typeof import("../hooks/useSessionMemory")>()),
		useAppMemory: appMemoryMock,
		useSessionMemory: sessionMemoryMock,
		// The light's own poll, fed from the same mocked reading.
		usePressureState: () => {
			const system = appMemoryMock()?.data?.system;
			return system ? pressureState(system) : undefined;
		},
	};
});

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: (...args: unknown[]) => getMock(...args), POST: (...args: unknown[]) => postMock(...args), PATCH: (...args: unknown[]) => patchMock(...args) },
	apiErrorCode: (error: unknown) => (error as { code?: string } | null)?.code,
	apiErrorMessage: (_error: unknown, fallback: string) => fallback,
	getApiBaseUrl: () => "http://127.0.0.1:3001",
	subscribeApiBaseUrl: () => () => undefined,
}));

vi.mock("../lib/bridge", () => ({
	aoBridge: {
		app: {
			onShortcut: () => () => {},
			onCloseShellTerminalShortcut: () => () => {},
			onPreviousTabShortcut: () => () => {},
			onNextTabShortcut: () => () => {},
			setCloseShellTerminalShortcutEnabled: () => {},
		},
		cloud: {
			getSession: vi.fn().mockResolvedValue(null),
			onSessionChanged: vi.fn(() => () => {}),
			signIn: vi.fn().mockResolvedValue(undefined),
			signOut: vi.fn().mockResolvedValue(undefined),
		},
		clipboard: {
			writeText: vi.fn(),
		},
		editorHandoff: {
			getState: vi.fn().mockResolvedValue({ targets: [], preferredEditorId: "cursor", workspaceAvailable: true }),
		},
		notifications: {
			show: (...args: unknown[]) => notificationShowMock(...args),
		},
	},
}));

vi.mock("../lib/platform", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/platform")>();
	return {
		...actual,
		isLinuxPlatform: () => false,
	};
});

import { isMacPlatform } from "../lib/platform";
import { useUiStore } from "../stores/ui-store";
import { aoBridge } from "../lib/bridge";
import { sessionScmSummaryQueryKey } from "../hooks/useSessionScmSummary";
import { ArchiveModalHost } from "./ArchiveModalHost";
import { SessionsBoard } from "./SessionsBoard";
import { latestSessionArtifacts, toBoardSessionPresentation } from "./SessionsBoardAdapters";
import { TooltipProvider } from "./ui/tooltip";
import { useViewPreferencesStore } from "../stores/view-preferences-store";

function renderBoard(projectId?: string) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderBoardWithClient(queryClient, projectId);
	return queryClient;
}

/** The board with the shell's archive modal host beside it, as the app mounts them. */
function renderBoardWithClient(queryClient: QueryClient, projectId?: string) {
	return render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<SessionsBoard projectId={projectId} />
				<ArchiveModalHost />
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

/** Opens the archive modal from the board's button; its rows mount the frame after it opens. */
async function expandArchive() {
	await userEvent.click(screen.getByRole("button", { name: /^Archived sessions, \d+$/ }));
	const dialog = await screen.findByRole("dialog", { name: "Archived sessions" });
	await within(dialog).findAllByTestId("session-archive-row");
	return dialog;
}

beforeEach(() => {
	// The memory light and card chips are Developer mode tools behind the Diagnostics toggle.
	useUiStore.setState({ developerMode: true, diagnostics: true, archiveModal: null });
	navigateMock.mockReset();
	notificationShowMock.mockReset().mockResolvedValue(undefined);
	postMock.mockReset().mockResolvedValue({ data: {} });
	patchMock.mockReset().mockResolvedValue({ data: {}, response: { status: 200 } });
	workspaceQueryMock.mockReset().mockReturnValue({ data: [], isError: false });
	appMemoryMock.mockReset().mockReturnValue({ data: undefined, isError: false });
	sessionMemoryMock.mockReset().mockReturnValue({ data: undefined, isError: false });
	offeringMock.mockReset().mockReturnValue({ defaultProvider: "coder" });
	participantsMock.mockReset().mockReturnValue(new Map());
	shareDialogMock.mockReset();
});

describe("SessionsBoard", () => {
	it("leaves a Cloud standalone agent's project for Home: it has no board", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [{ id: "agent-1", name: "Fix the flake", kind: "cloud", standaloneAgent: true, path: "", sessions: [] }],
			isSuccess: true,
		});
		renderBoard("agent-1");
		await waitFor(() => expect(navigateMock).toHaveBeenCalledWith({ to: "/", replace: true }));
	});

	it("shows the Cloud loader instead of Chat while a cloud orchestrator is starting", () => {
		workspaceQueryMock.mockReturnValue({ data: [{ id: "p1", name: "Cloud project", kind: "cloud", path: "", sessions: [] }], isSuccess: true });
		useUiStore.getState().setProjectProvisioning("p1", true);
		try {
			renderBoard("p1");
			expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
			expect(screen.queryByLabelText("Message the agent")).not.toBeInTheDocument();
		} finally {
			useUiStore.getState().setProjectProvisioning("p1", false);
		}
	});

	it("starts a Freestyle cloud orchestrator in place, on its conversation, and keeps the loader for Coder", () => {
		workspaceQueryMock.mockReturnValue({ data: [{ id: "p1", name: "Cloud project", kind: "cloud", path: "", sessions: [] }], isSuccess: true });
		useUiStore.getState().setProjectProvisioning("p1", true);
		try {
			cloudProjectsMock.mockReturnValue([{ id: "p1", config: { sandboxProvider: "freestyle" } }]);
			renderBoard("p1");
			expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
			const composer = screen.getByRole("combobox", { name: "Message the agent" });
			expect(composer.closest("form")).toHaveAttribute("data-starting", "true");
			cleanup();
			// The org default applies to a project with no provider of its own (Coder here).
			cloudProjectsMock.mockReturnValue([{ id: "p1", config: {} }]);
			renderBoard("p1");
			expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
			expect(screen.queryByRole("combobox", { name: "Message the agent" })).not.toBeInTheDocument();
		} finally {
			cloudProjectsMock.mockReturnValue(undefined);
			useUiStore.getState().setProjectProvisioning("p1", false);
		}
	});

	it("starts a just-created Freestyle project's orchestrator once, without showing the empty board", async () => {
		workspaceQueryMock.mockReturnValue({ data: [{ id: "p1", name: "Cloud project", kind: "cloud", path: "", sessions: [] }], isSuccess: true });
		cloudProjectsMock.mockReturnValue([{ id: "p1", config: { sandboxProvider: "freestyle" } }]);
		spawnCloudOrchestratorMock.mockReset().mockReturnValue(new Promise(() => {}));
		useUiStore.getState().setAutoStartOrchestrator("p1", true);
		try {
			renderBoard("p1");
			expect(screen.queryByTestId("board")).not.toBeInTheDocument();
			expect(screen.getByRole("combobox", { name: "Message the agent" }).closest("form")).toHaveAttribute("data-starting", "true");
			await waitFor(() => expect(spawnCloudOrchestratorMock).toHaveBeenCalledTimes(1));
			expect(useUiStore.getState().autoStartOrchestratorProjectIds.has("p1")).toBe(false);
		} finally {
			cloudProjectsMock.mockReturnValue(undefined);
			useUiStore.getState().setAutoStartOrchestrator("p1", false);
		}
	});

	it("offers a guest of a shared project no Task, orchestrator or missing-orchestrator notice", () => {
		const worker = boardSession({ id: "s1", title: "Upgrade to React 20", status: "working", cloud: { orgId: "org-elsewhere", shared: true } });
		workspaceQueryMock.mockReturnValue({ data: [{ ...workspaceWithSessions([worker]), kind: "cloud", cloudOrgId: "org-elsewhere", shared: { byName: "Asha" } }], isSuccess: true });
		renderBoard("p1");
		expect(screen.queryByRole("button", { name: /^(Task|New task)$/ })).toBeNull();
		expect(screen.queryByText("No orchestrator is running for this project.")).toBeNull();
	});

	it("offers a guest Leave project in the header of a project shared as a whole, and the owner none", () => {
		useUiStore.setState({ leaveShareTarget: null });
		const worker = boardSession({ id: "s1", title: "Upgrade to React 20", status: "working", cloud: { orgId: "org-elsewhere", shared: true } });
		workspaceQueryMock.mockReturnValue({ data: [{ ...workspaceWithSessions([worker]), kind: "cloud", cloudOrgId: "org-elsewhere", shared: { byName: "Asha", wholeProject: { byName: "Asha" }, sessions: {} } }], isSuccess: true });
		renderBoard("p1");
		fireEvent.click(screen.getByRole("button", { name: "Leave project" }));
		expect(useUiStore.getState().leaveShareTarget).toMatchObject({ kind: "project", orgId: "org-elsewhere", projectId: "p1" });
		cleanup();
		// Only some sessions shared: nothing to leave from the project's header.
		workspaceQueryMock.mockReturnValue({ data: [{ ...workspaceWithSessions([worker]), kind: "cloud", cloudOrgId: "org-elsewhere", shared: { byName: "Asha", sessions: { s1: {} } } }], isSuccess: true });
		renderBoard("p1");
		expect(screen.queryByRole("button", { name: "Leave project" })).toBeNull();
		cleanup();
		workspaceQueryMock.mockReturnValue({ data: [{ ...workspaceWithSessions([worker]), kind: "cloud", cloudOrgId: "org-mine" }], isSuccess: true });
		renderBoard("p1");
		expect(screen.queryByRole("button", { name: "Leave project" })).toBeNull();
	});

	it("keeps Task and the missing-orchestrator notice on the owner's own project", () => {
		const worker = boardSession({ id: "s1", title: "Upgrade to React 20", status: "working", cloud: { orgId: "org-mine" } });
		workspaceQueryMock.mockReturnValue({ data: [{ ...workspaceWithSessions([worker]), kind: "cloud", cloudOrgId: "org-mine" }], isSuccess: true });
		renderBoard("p1");
		expect(screen.getAllByRole("button", { name: /^(Task|New task)$/ }).length).toBeGreaterThan(0);
	});

	it("leaves an unflagged cloud project on its board", () => {
		workspaceQueryMock.mockReturnValue({ data: [{ id: "p1", name: "Cloud project", kind: "cloud", path: "", sessions: [] }], isSuccess: true });
		cloudProjectsMock.mockReturnValue([{ id: "p1", config: { sandboxProvider: "freestyle" } }]);
		spawnCloudOrchestratorMock.mockReset();
		try {
			renderBoard("p1");
			expect(screen.getByTestId("board")).toBeInTheDocument();
			expect(spawnCloudOrchestratorMock).not.toHaveBeenCalled();
		} finally {
			cloudProjectsMock.mockReturnValue(undefined);
		}
	});

	it("shows the orchestrator launch surface immediately after project setup", () => {
		workspaceQueryMock.mockReturnValue({ data: [{ id: "p1", name: "New project", path: "/tmp/new-project", sessions: [] }], isSuccess: true });
		useUiStore.getState().setProjectProvisioning("p1", true);
		try {
			renderBoard("p1");
			expect(screen.getByText("Starting your orchestrator")).toBeInTheDocument();
			expect(screen.getByLabelText("Message the agent")).toBeInTheDocument();
			expect(screen.getByTestId("session-workspace-topbar")).toBeInTheDocument();
		} finally {
			useUiStore.getState().setProjectProvisioning("p1", false);
		}
	});

	it("copies a session's id from its card's context menu, for pasting into an orchestrator", async () => {
		const user = userEvent.setup();
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "s1", title: "Fix login", status: "working" })])],
			isSuccess: true, isError: false,
		});
		renderBoard("p1");

		vi.mocked(aoBridge.clipboard.writeText).mockResolvedValue(undefined);
		fireEvent.contextMenu(await screen.findByText("Fix login"));
		await user.click(await screen.findByRole("menuitem", { name: "Copy session ID" }));
		expect(aoBridge.clipboard.writeText).toHaveBeenCalledWith("s1");
	});

	it("renames a session from its card's context menu", async () => {
		const user = userEvent.setup();
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "s1", title: "Fix login", status: "working" })])],
			isSuccess: true, isError: false,
		});
		renderBoard("p1");

		fireEvent.contextMenu(await screen.findByText("Fix login"));
		await user.click(await screen.findByRole("menuitem", { name: "Rename Fix login" }));
		const dialog = await screen.findByRole("dialog");
		const input = within(dialog).getByRole("textbox", { name: "Rename Fix login" });
		await user.clear(input);
		await user.type(input, "Fix login redirect");
		await user.click(within(dialog).getByRole("button", { name: "Rename" }));

		await waitFor(() => expect(patchMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}", {
			params: { path: { sessionId: "s1" } },
			body: { displayName: "Fix login redirect" },
		}));
		expect(navigateMock).not.toHaveBeenCalled();
	});

	describe("sharing from a card", () => {
		const shareName = (title: string) => `Share “${title}”`;
		function cloudBoard(sessions: WorkspaceSession[], project: Partial<WorkspaceSummary> = {}) {
			offeringMock.mockReturnValue({ defaultProvider: "coder", features: ["share"], org: { id: "org-mine" } });
			workspaceQueryMock.mockReturnValue({
				data: [{ ...workspaceWithSessions(sessions), name: "acme/web", kind: "cloud", cloudOrgId: "org-mine", ...project }],
				isSuccess: true, isError: false,
			});
		}

		it("opens the session's share dialog from its card, without opening the session", async () => {
			cloudBoard([boardSession({ id: "s1", title: "Fix login", status: "working", cloud: { orgId: "org-mine" } })]);
			renderBoard("p1");
			expect(screen.queryByRole("dialog", { name: "Share dialog" })).toBeNull();
			await userEvent.click(await screen.findByRole("button", { name: shareName("Fix login") }));
			const dialog = await screen.findByRole("dialog", { name: "Share dialog" });
			expect(dialog.dataset).toMatchObject({ session: "s1", sessionName: "Fix login", projectName: "acme/web", org: "org-mine", project: "p1", viewOnly: "false" });
			expect(navigateMock).not.toHaveBeenCalled();
		});

		it("shares an AO Cloud automation run's session from its card only to watch", async () => {
			cloudBoard([
				boardSession({ id: "s1", title: "Nightly debt", status: "working", cloud: { orgId: "org-mine", automationRunId: "run-1" } }),
				boardSession({ id: "s2", title: "Fix login", status: "working", cloud: { orgId: "org-mine" } }),
			]);
			renderBoard("p1");
			await userEvent.click(await screen.findByRole("button", { name: shareName("Nightly debt") }));
			expect((await screen.findByRole("dialog", { name: "Share dialog" })).dataset.viewOnly).toBe("true");
		});

		it("opens the same dialog from the people circles on an already shared session", async () => {
			cloudBoard([boardSession({ id: "s1", title: "Fix login", status: "working", cloud: { orgId: "org-mine" } })]);
			participantsMock.mockReturnValue(new Map([["s1", [{ userId: "v", name: "Vaanya", present: true, state: "idle" }]]]));
			renderBoard("p1");
			const circles = await screen.findByRole("button", { name: /Vaanya/ });
			await userEvent.click(circles);
			expect((await screen.findByRole("dialog", { name: "Share dialog" })).dataset.session).toBe("s1");
			expect(navigateMock).not.toHaveBeenCalled();
		});

		it.each([
			["a local session", boardSession({ id: "s1", title: "Fix login", status: "working" }), {}, { features: ["share"], org: { id: "org-mine" } }],
			["a session shared from another organization", boardSession({ id: "s1", title: "Fix login", status: "working", cloud: { orgId: "org-elsewhere", shared: true } }), {}, { features: ["share"], org: { id: "org-mine" } }],
			["an organization without sharing", boardSession({ id: "s1", title: "Fix login", status: "working", cloud: { orgId: "org-mine" } }), {}, { features: [], org: { id: "org-mine" } }],
			["a terminated session", boardSession({ id: "s1", title: "Fix login", status: "working", isTerminated: true, cloud: { orgId: "org-mine" } }), {}, { features: ["share"], org: { id: "org-mine" } }],
		])("offers no Share on %s", async (_name, session, project, offering) => {
			cloudBoard([session, boardSession({ id: "s2", title: "Other task", status: "working" })], project);
			offeringMock.mockReturnValue({ defaultProvider: "coder", ...offering });
			renderBoard("p1");
			await screen.findByText("Other task");
			expect(screen.queryByRole("button", { name: shareName("Fix login") })).toBeNull();
			expect(document.querySelector("[data-board-share-session]")).toBeNull();
		});
	});

	it("says a session's status could not be verified, without offering a retry", () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "unverified", title: "Unverified task", status: "unknown", displayStatus: "Working", statusReadiness: "unavailable" })])],
			isSuccess: true, isError: false,
		});
		renderBoard("p1");
		const card = screen.getByText("Unverified task").closest<HTMLElement>('[data-testid="board-session-card"]')!;
		expect(within(card).queryByText("Working")).not.toBeInTheDocument();
		expect(screen.getByText("Unable to verify")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Retry status check" })).not.toBeInTheDocument();
		expect(postMock).not.toHaveBeenCalled();
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("shows what a session costs the machine on its card", () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				boardSession({ id: "running", title: "Running task", status: "idle", activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" } }),
				boardSession({ id: "quiet", title: "Quiet task", status: "idle", activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" } }),
			])],
			isSuccess: true, isError: false,
		});
		sessionMemoryMock.mockReturnValue({
			isError: false,
			data: new Map([["running", { sessionId: "running", rssBytes: 641_728_512, processCount: 3, cpuPercent: 82.4, sampledAt: "", processes: [] }]]),
		});
		renderBoard("p1");
		// The card says what the session costs the machine right now; an unsampled one shows nothing, never 0 MB.
		expect(screen.getAllByTestId("session-resource")).toHaveLength(1);
		expect(screen.getByTestId("session-resource")).toHaveTextContent("612 MB");
		expect(screen.getByTestId("session-resource")).toHaveAttribute("data-resource-tone", "neutral");
	});

	it.each([
		["outside Developer mode", { developerMode: false, diagnostics: true }],
		["with Diagnostics off in Developer mode", { developerMode: true, diagnostics: false }],
	])("shows no memory light or card memory %s", async (_case, flags) => {
		useUiStore.setState(flags);
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "running", title: "Running task", status: "idle", activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" } })])],
			isSuccess: true, isError: false,
		});
		sessionMemoryMock.mockReturnValue({
			isError: false,
			data: new Map([["running", { sessionId: "running", rssBytes: 641_728_512, processCount: 3, cpuPercent: 82.4, sampledAt: "", processes: [] }]]),
		});
		appMemoryMock.mockReturnValue({ isError: false, data: { app: { rssBytes: 2 * 1024 ** 3, processCount: 4, cpuPercent: 0 }, liveCount: 1 } });
		renderBoard("p1");
		expect(await screen.findByText("Running task")).toBeInTheDocument();
		expect(screen.queryByTestId("session-resource")).not.toBeInTheDocument();
		expect(screen.queryByTestId("app-memory-indicator")).not.toBeInTheDocument();
	});

	it("shows AO memory pressure before the Task button, and no archive bar with nothing archived", async () => {
		const GIB = 1024 ** 3;
		appMemoryMock.mockReturnValue({
			isError: false,
			data: {
				app: { rssBytes: 12 * GIB, processCount: 20, cpuPercent: 40 },
				system: { totalBytes: 32 * GIB, availableBytes: 2 * GIB, swapTotalBytes: 0, swapUsedBytes: 0, swapBytesPerSec: 0, cpuCount: 8, load1: 1, cpuPercent: 0, pressureRaw: 35, pressureSource: "psi" },
				liveCount: 1,
			},
		});
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "live", title: "Live task", status: "working" })])],
			isSuccess: true, isError: false,
		});
		renderBoard("p1");
		expect(screen.queryByRole("button", { name: /^Archived sessions, \d+$/ })).not.toBeInTheDocument();
		const indicator = screen.getByTestId("app-memory-indicator");
		// In the board's action row, ahead of the Task button.
		expect(indicator.closest(".workspace-topbar-actions")).not.toBeNull();
		const task = screen.getByRole("button", { name: "New task" });
		expect(indicator.compareDocumentPosition(task) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(indicator).toHaveTextContent("12.0 GB");
		expect(indicator).toHaveAttribute("data-memory-state", "tight");
		expect(indicator).toHaveAttribute("aria-label", "Tight · 2.0 GB free of 32.0 GB · Orchestrator holds 12.0 GB · pressure 35.0");
		await userEvent.click(indicator);
		expect(await screen.findByTestId("session-memory-stacked")).toBeInTheDocument();
	});

	it.each([
		["acme/demo#42", "https://github.com/acme/demo/issues/42"],
		["https://github.com/acme/demo/issues/42", "https://github.com/acme/demo/issues/42"],
		["https://gitlab.com/group/sub/demo/-/issues/42", "https://gitlab.com/group/sub/demo/-/issues/42"],
	])("links manual issue %s on the board", async (issueId, url) => {
		getMock.mockResolvedValue({ data: { status: "ok", project: { repo: "git@github.com:acme/demo.git" } } });
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "issue-session", title: "Issue task", issueId, status: "idle" })])],
			isSuccess: true, isError: false,
		});
		renderBoard("p1");
		const issue = await screen.findByRole("link", { name: /^Issue:/ });
		expect(issue).toHaveAttribute("href", url);
		expect(issue).toHaveAttribute("target", "_blank");
	});

	it.each(["42", "#42", "https://example.com/acme/demo/issues/42"])("leaves %s unlinked on the board", async (issueId) => {
		getMock.mockResolvedValue({ data: { status: "ok", project: { repo: "git@github.com:acme/demo.git" } } });
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "issue-session", title: "Issue task", issueId, status: "idle" })])],
			isSuccess: true, isError: false,
		});
		renderBoard("p1");
		await screen.findByText("Issue task");
		expect(screen.queryByRole("link", { name: /Issue/ })).not.toBeInTheDocument();
	});

	// The card shows what happens next only if the adapter hands it over.
	it("hands the daemon's next step to the card", () => {
		const presentation = toBoardSessionPresentation(
			boardSession({ id: "next-step-session", nextStep: "Waiting on your answer: A or B?", status: "idle", title: "asking task" }),
		);

		expect(presentation.nextStep).toBe("Waiting on your answer: A or B?");
	});

	it("uses the last human message time rather than generic session updatedAt", () => {
		const presentation = toBoardSessionPresentation(
			boardSession({
				id: "timestamp-session",
				lastUserMessageAt: "2026-01-01T09:00:00Z",
				status: "idle",
				title: "timestamp task",
				updatedAt: "2026-01-01T10:00:00Z",
			}),
		);

		expect(presentation.lastUserMessageAt).toBe("2026-01-01T09:00:00Z");
	});

	it("localizes dynamic card actions and pull request lifecycle labels", async () => {
		await appI18n.changeLanguage("zh-CN");
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-localized",
						title: "localized worker",
						status: "pr_open",
						prs: [
							{
								url: "https://github.com/acme/repo/pull/42",
								number: 42,
								state: "open",
								ci: "passing",
								review: "approved",
								mergeability: "mergeable",
								reviewComments: false,
								updatedAt: "2026-01-01T00:00:00Z",
							},
						],
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		try {
			renderBoard("p1");
			expect(screen.getByRole("button", { name: "归档 localized worker" })).toBeInTheDocument();
			expect(screen.getByRole("link", { name: "PR #42 已打开" })).toHaveAttribute(
				"href",
				"https://github.com/acme/repo/pull/42",
			);
		} finally {
			await appI18n.changeLanguage("en");
		}
	});

	it("does not show an agent setup warning on the board", () => {
		renderBoard();

		expect(screen.queryByText(/reload agents/i)).not.toBeInTheDocument();
	});

	it("shows the Board identity and compact actions in the in-panel board chrome", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				{
					id: "p1",
					name: "solkit-ui",
					path: "/tmp/solkit-ui",
					kind: "single_repo",
					sessions: [
						{
							id: "s1",
							workspaceId: "p1",
							workspaceName: "solkit-ui",
							title: "test",
							provider: "codex",
							branch: "ao/dev/solkit-ui-5/root",
							status: "running",
							activity: { state: "working", lastActivityAt: "2026-01-01T00:00:00Z" },
							updatedAt: "2026-01-01T00:00:00Z",
							prs: [],
						},
					],
				},
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		expect(screen.getByTestId("board-topbar-label").textContent).toContain("Board");
		expect(screen.queryByText("solkit-ui")).toBeNull();
		expect(screen.getByRole("button", { name: "New task" }).closest(".center-panel-titlebar")).toHaveClass(
			"workspace-topbar-container",
		);
		expect(
			within(screen.getByRole("button", { name: "New task" })).getByText("Task").hasAttribute("data-compact-label"),
		).toBe(true);
	});

	it.each([
		["active", "Working"],
		["idle", "Idle"],
	] as const)("shows %s orchestrator activity in the in-panel board toolbar", (state, label) => {
		workspaceQueryMock.mockReturnValue({
			data: [
				{
					id: "p1",
					name: "solkit-ui",
					path: "/tmp/solkit-ui",
					sessions: [
						{
							id: "orch-1",
							workspaceId: "p1",
							workspaceName: "solkit-ui",
							title: "orchestrator",
							provider: "codex",
							kind: "orchestrator",
							branch: "main",
							status: "working",
							activity: { state, lastActivityAt: "2026-01-01T00:00:00Z" },
							updatedAt: "2026-01-01T00:00:00Z",
							prs: [],
						},
					],
				},
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		const button = screen.getByRole("button", { name: `Orchestrator, ${label}` });
		const indicator = button.querySelector("span.size-dot-sm");
		expect(within(button).getByText("Orchestrator").hasAttribute("data-compact-label")).toBe(true);
		expect(indicator).toBeNull();
	});

	it("shows the Board crumb on the root board when actions live in the panel", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				{
					id: "p1",
					name: "solkit-ui",
					path: "/tmp/solkit-ui",
					sessions: [],
				},
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard();

		expect(screen.getByText("Board")).toBeInTheDocument();
	});

	it("labels an idle session as Idle, not Working", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				{
					id: "p1",
					name: "radic",
					path: "/tmp/radic",
					sessions: [
						{
							id: "s1",
							workspaceId: "p1",
							workspaceName: "radic",
							title: "brand-font-pipeline",
							provider: "claude-code",
							branch: "ao/radic-5",
							status: "idle",
							activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" },
							updatedAt: "2026-01-01T00:00:00Z",
							prs: [],
						},
					],
				},
			],
			isError: false,
		});

		renderBoard("p1");

		const idleCard = screen
			.getByText("brand-font-pipeline")
			.closest('[data-testid="board-session-card"]') as HTMLElement;
		expect(within(idleCard).getByText("Idle")).toBeInTheDocument();
		const terminateButton = within(idleCard).getByRole("button", { name: "Archive brand-font-pipeline" });
		expect(terminateButton).toHaveClass("opacity-0", "group-hover:opacity-100", "group-focus-within:opacity-100");
		expect(terminateButton.querySelector("svg")).toHaveClass("icon-archive");
		expect(within(idleCard).getByText("Idle").parentElement?.parentElement).toHaveClass("flex");
		expect(within(idleCard).getByText("brand-font-pipeline")).toHaveClass("font-semibold", "line-clamp-2");
	});

	it("styles a working card from its building lane without inferring from runtime activity", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-active",
						title: "active-card-task",
						status: "working",
						activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" },
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");
		const card = screen.getByText("active-card-task").closest('[data-testid="board-session-card"]') as HTMLElement;
		const working = within(card).getByText("Working").parentElement as HTMLElement;
		expect(working).toHaveAttribute("data-kanban-column", "building");
		expect(working).toHaveClass("text-status-working");
		expect(working.style.getPropertyValue("--session-status-tone")).toBe("");
		expect(working.querySelector('[data-kanban-glyph="building"] .animate-spin')).not.toBeNull();
	});

	// A multi-PR session aggregates `status` from its worst open PR while
	// `displayStatus` comes from its best one, so a settled "Mergeable" card can
	// carry status `review_pending`. The loader must follow the label the card
	// actually shows, not the hidden aggregate, or an idle session spins forever.
	it("does not spin a settled Mergeable card whose worst PR aggregates to review_pending", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-mergeable",
						title: "mergeable-card-task",
						status: "review_pending",
						displayStatus: "Mergeable",
						kanbanColumn: "ready",
						activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" },
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");
		const card = screen.getByText("mergeable-card-task").closest('[data-testid="board-session-card"]') as HTMLElement;
		const status = within(card).getByTestId("session-status");
		expect(status).toHaveTextContent("Mergeable");
		expect(status.querySelector(".animate-spin")).toBeNull();
	});

	// A card leads its status with its lane's glyph, the one the lane header
	// and the sidebar row show: AO's review loop is Validating's hourglass, and
	// only a working agent's card spins.
	it("leads a Retrying review card with Validating's glyph, not a spinner", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-review-pending",
						title: "review-pending-card-task",
						status: "review_pending",
						displayStatus: "Retrying review",
						kanbanColumn: "validating",
						activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" },
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");
		const card = screen.getByText("review-pending-card-task").closest('[data-testid="board-session-card"]') as HTMLElement;
		const status = within(card).getByTestId("session-status");
		expect(status).toHaveTextContent("Retrying review");
		const glyph = within(card).getByTestId("session-status-glyph");
		expect(glyph).toHaveAttribute("data-kanban-glyph", "validating");
		expect(glyph).toHaveAccessibleName("Validating");
		expect(status.querySelector(".animate-spin")).toBeNull();
	});

	// The loader follows the phrase: a working agent gets the "Working" phrase
	// from the daemon, so a card that still reads "Mergeable" describes a settled PR.
	it("does not spin a Mergeable card even while its agent is active", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-mergeable-active",
						title: "mergeable-active-task",
						status: "working",
						displayStatus: "Mergeable",
						kanbanColumn: "ready",
						activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" },
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");
		const card = screen.getByText("mergeable-active-task").closest('[data-testid="board-session-card"]') as HTMLElement;
		const status = within(card).getByTestId("session-status");
		expect(status.querySelector(".animate-spin")).toBeNull();
	});

	it("paints a Merged card purple and holds the loader even while its agent keeps running", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-merged-active",
						title: "merged-active-task",
						status: "working",
						displayStatus: "Merged",
						kanbanColumn: "ready",
						activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" },
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");
		const card = screen.getByText("merged-active-task").closest('[data-testid="board-session-card"]') as HTMLElement;
		const status = within(card).getByTestId("session-status");
		expect(status).toHaveTextContent("Merged");
		expect(status).toHaveClass("text-status-merged");
		expect(status).not.toHaveClass("text-success", "text-status-ready");
		expect(status.querySelector(".animate-spin")).toBeNull();
	});

	it("paints Closed without merge red while keeping merged status purple", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-closed-without-merge",
						title: "closed-without-merge-task",
						status: "idle",
						displayStatus: "Closed without merge",
						kanbanColumn: "ready",
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");
		const card = screen.getByText("closed-without-merge-task").closest('[data-testid="board-session-card"]') as HTMLElement;
		const status = within(card).getByTestId("session-status");
		expect(status).toHaveTextContent("Closed without merge");
		expect(status).toHaveClass("text-status-exited");
		expect(status).not.toHaveClass("text-status-ready", "text-status-merged");
	});

	it("labels a provisioning card with the agent being started", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-spawning",
						title: "spawning-card-task",
						status: "working",
						provisionState: "provisioning",
						branch: "ao/s-spawning/root",
						provisionSteps: [{ id: "worktree", status: "running" }],
						activity: { state: "exited", lastActivityAt: "2026-01-01T00:00:00Z" },
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");
		const card = screen.getByText("spawning-card-task").closest('[data-testid="board-session-card"]') as HTMLElement;
		expect(within(card).getByText("Starting Claude Code…")).toBeInTheDocument();
		expect(within(card).getByRole("status")).toHaveClass("chat-working-shimmer");
		expect(within(card).queryByText("ao/s-spawning/root")).not.toBeInTheDocument();
		expect(within(card).queryByText("Working")).not.toBeInTheDocument();
		expect(within(card).queryByText("Exited")).not.toBeInTheDocument();
	});

	it("shows naming shimmer on a synchronous orchestrator-created worker until its worktree is ready", () => {
		const worker = boardSession({
			id: "s-delegated",
			title: "Review: composer correctness",
			status: "idle",
			provisionState: "ready",
			branch: undefined,
			provisionSteps: [{ id: "worktree", status: "running" }],
		});
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([worker])], isError: false, isSuccess: true,
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = renderBoardWithClient(queryClient, "p1");
		const card = () => screen.getByText(worker.title).closest('[data-testid="board-session-card"]') as HTMLElement;
		expect(within(card()).getByRole("status")).toHaveClass("chat-working-shimmer");
		expect(within(card()).getByRole("status").textContent).not.toMatch(/…|\.\.\./);

		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([{ ...worker, branch: "ao/composer-review/root", provisionSteps: [{ id: "worktree", status: "done" }] }])],
			isError: false, isSuccess: true,
		});
		view.rerender(<QueryClientProvider client={queryClient}><TooltipProvider><SessionsBoard projectId="p1" /></TooltipProvider></QueryClientProvider>);
		expect(within(card()).queryByRole("status")).not.toBeInTheDocument();
		expect(within(card()).getByText("composer-review")).toBeInTheDocument();
	});

	it("shows start failure instead of Idle on a failed card", () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({
				id: "s-setup-failed",
				title: "failed-setup-task",
				status: "idle",
				displayStatus: "Idle",
				provisionState: "failed",
			})])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");
		const card = screen.getByText("failed-setup-task").closest('[data-testid="board-session-card"]') as HTMLElement;
		expect(within(card).getByTestId("session-status")).toHaveTextContent("Start failed");
		expect(within(card).queryByText("Idle")).not.toBeInTheDocument();
	});

	it("styles legacy statuses from their status-implied Kanban columns", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				{
					id: "p1",
					name: "radic",
					path: "/tmp/radic",
					sessions: [
						{
							id: "s0",
							workspaceId: "p1",
							workspaceName: "radic",
							title: "idle-card-task",
							provider: "claude-code",
							branch: "ao/radic-5",
							status: "idle",
							activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" },
							updatedAt: "2026-01-01T00:00:00Z",
							prs: [],
						},
						{
							id: "s1",
							workspaceId: "p1",
							workspaceName: "radic",
							title: "no-signal-card-task",
							provider: "claude-code",
							branch: "ao/radic-6",
							status: "no_signal",
							activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" },
							updatedAt: "2026-01-01T00:00:00Z",
							prs: [],
						},
						{
							id: "s2",
							workspaceId: "p1",
							workspaceName: "radic",
							title: "draft-card-task",
							provider: "claude-code",
							branch: "ao/radic-7",
							status: "draft",
							activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" },
							updatedAt: "2026-01-01T00:00:00Z",
							prs: [],
						},
					],
				},
			],
			isError: false,
		});

		renderBoard("p1");
		const idleCard = screen.getByText("idle-card-task").closest('[data-testid="board-session-card"]') as HTMLElement;
		const noSignalCard = screen.getByText("no-signal-card-task").closest('[data-testid="board-session-card"]') as HTMLElement;
		const draftCard = screen.getByText("draft-card-task").closest('[data-testid="board-session-card"]') as HTMLElement;

		expect(within(idleCard).getByText("Idle").parentElement).toHaveAttribute(
			"data-kanban-column",
			"building",
		);
		// A silent agent is not working: it waits with the stopped ones.
		expect(within(noSignalCard).getByText("No signal").parentElement).toHaveAttribute(
			"data-kanban-column",
			"needs_attention",
		);
		expect(within(draftCard).getByText("Draft PR").parentElement).toHaveAttribute(
			"data-kanban-column",
			"validating",
		);
	});

	// The daemon places a silent session: with no live PR it needs attention,
	// but one whose PR an AO loop is still fixing stays in that loop's lane.
	it("keeps a no-signal card in the column the daemon sent", () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				boardSession({
					id: "no-signal-ci",
					title: "silent fixer",
					status: "ci_failed",
					kanbanColumn: "validating",
					displayStatus: "No signal",
				}),
			])],
			isError: false,
		});

		renderBoard("p1");
		const card = screen.getByText("silent fixer").closest('[data-testid="board-session-card"]') as HTMLElement;
		expect(within(card).getByText("No signal").parentElement).toHaveAttribute("data-kanban-column", "validating");
		const validating = screen.getAllByTestId("board-column").find((column) => column.dataset.column === "validating");
		expect(within(validating!).getByText("silent fixer")).toBeInTheDocument();
	});

	it.each([
		["building", "building"],
		["validating", "validating"],
		// An older cloud's needs_review is no longer a lane: a pending review validates.
		["needs_review", "validating"],
		["ready", "ready"],
		[undefined, "validating"],
	] as const)("places a silent cloud session with lane %s in %s", (kanbanColumn, expectedColumn) => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				boardSession({
					id: "cloud-no-signal-review",
					title: "silent cloud reviewer",
					status: "review_pending",
					kanbanColumn,
					displayStatus: "No signal",
					cloud: { orgId: "org-mine" },
				}),
			])],
			isError: false,
		});

		renderBoard("p1");
		const card = screen.getByText("silent cloud reviewer").closest('[data-testid="board-session-card"]') as HTMLElement;
		expect(within(card).getByText("No signal").parentElement).toHaveAttribute("data-kanban-column", expectedColumn);
		expect(card.closest('[data-testid="board-column"]')).toHaveAttribute("data-column", expectedColumn);
	});

	it.each([
		[undefined, "building"],
		// ...and a silent one needs attention.
		["needs_review", "needs_attention"],
	] as const)("places a cloud no_signal status with lane %s in %s", (kanbanColumn, expectedColumn) => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				boardSession({
					id: "cloud-legacy-no-signal",
					title: "silent cloud worker",
					status: "no_signal",
					kanbanColumn,
					cloud: { orgId: "org-mine" },
				}),
			])],
			isError: false,
		});

		renderBoard("p1");
		const card = screen.getByText("silent cloud worker").closest('[data-testid="board-session-card"]') as HTMLElement;
		expect(within(card).getByText("No signal").parentElement).toHaveAttribute("data-kanban-column", expectedColumn);
		expect(card.closest('[data-testid="board-column"]')).toHaveAttribute("data-column", expectedColumn);
	});

	it("keeps a PR-less exited session in Needs attention with an Exited badge", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					{
						id: "s-exited",
						workspaceId: "p1",
						workspaceName: "radic",
						title: "agent-exited-task",
						provider: "codex",
						branch: "ao/exited",
						status: "exited",
						// What the daemon derives for a stopped worker with no PR. Set
						// explicitly so this covers the daemon path, not the older-daemon
						// fallback.
						kanbanColumn: "needs_attention",
						activity: { state: "exited", lastActivityAt: "2026-01-01T00:00:00Z" },
						updatedAt: "2026-01-01T00:00:00Z",
						prs: [],
					},
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		// Lanes follow the daemon's column; the card keeps its Exited badge.
		const attentionColumn = screen.getByLabelText("Needs attention sessions");
		expect(within(attentionColumn).getByText("agent-exited-task")).toBeInTheDocument();
		expect(within(attentionColumn).getByText("Exited").parentElement).toHaveAttribute(
			"data-kanban-column",
			"needs_attention",
		);
	});

	it("swaps the building lane's cards when navigating between project boards", () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		workspaceQueryMock.mockReturnValue({
			data: [
				{
					id: "p1",
					name: "radic",
					path: "/tmp/radic",
					sessions: [
						{
							id: "p1-active",
							workspaceId: "p1",
							workspaceName: "radic",
							title: "p1 active",
							provider: "claude-code",
							branch: "ao/radic-active",
							status: "working",
							activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" },
							updatedAt: "2026-01-01T00:00:00Z",
							prs: [],
						},
						{
							id: "p1-idle",
							workspaceId: "p1",
							workspaceName: "radic",
							title: "p1 idle",
							provider: "claude-code",
							branch: "ao/radic-idle",
							status: "idle",
							activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" },
							updatedAt: "2026-01-01T00:00:00Z",
							prs: [],
						},
					],
				},
				{
					id: "p2",
					name: "other",
					path: "/tmp/other",
					sessions: [
						{
							id: "p2-active",
							workspaceId: "p2",
							workspaceName: "other",
							title: "p2 active",
							provider: "claude-code",
							branch: "ao/other-active",
							status: "working",
							activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" },
							updatedAt: "2026-01-01T00:00:00Z",
							prs: [],
						},
						{
							id: "p2-idle",
							workspaceId: "p2",
							workspaceName: "other",
							title: "p2 idle",
							provider: "claude-code",
							branch: "ao/other-idle",
							status: "idle",
							activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" },
							updatedAt: "2026-01-01T00:00:00Z",
							prs: [],
						},
					],
				},
			],
			isError: false,
		});
		const view = renderBoardWithClient(queryClient, "p1");

		const p1Lane = screen.getByRole("region", { name: "Working sessions" });
		expect(p1Lane).toHaveTextContent("p1 idle");
		expect(p1Lane).toHaveTextContent("p1 active");

		view.rerender(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<SessionsBoard projectId="p2" />
				</TooltipProvider>
			</QueryClientProvider>,
		);

		const p2Lane = screen.getByRole("region", { name: "Working sessions" });
		expect(screen.queryByText("p1 idle")).not.toBeInTheDocument();
		expect(p2Lane).toHaveTextContent("p2 idle");
		expect(p2Lane).toHaveTextContent("p2 active");
	});

	it("opens the archive as a searchable list of sessions", async () => {
		const archivedSession = terminatedSession();
		const mergedPr = archivedSession.prs[0];
		if (!mergedPr) throw new Error("Archived-session fixture requires a pull request");
		archivedSession.prs = [
			{
				...mergedPr,
				number: 41,
				state: "open",
				url: "https://github.com/example/radic/pull/41",
			},
			mergedPr,
		];
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([archivedSession, terminatedSession({ id: "s-other", title: "other worker", branch: "ao/other", prs: [] })])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		// The board keeps only a quiet entry point; no rows render until it opens.
		const archiveButton = screen.getByRole("button", { name: "Archived sessions, 2" });
		expect(archiveButton).toHaveAttribute("aria-haspopup", "dialog");
		expect(within(archiveButton).getByText("2")).toBeInTheDocument();
		expect(screen.queryByText("dead worker")).not.toBeInTheDocument();

		const archive = await expandArchive();
		const search = within(archive).getByRole("combobox");
		expect(search).toHaveFocus();
		const row = within(archive).getByText("dead worker").closest<HTMLElement>("[role='gridcell']");
		expect(row).not.toBeNull();
		expect(within(archive).queryByTestId("board-session-card")).not.toBeInTheDocument();
		expect(within(row!).getByRole("img", { name: "claude-code" })).toBeInTheDocument();
		// One project's archive names the branch alone, not the project on every row.
		expect(within(row!).getByText("ao/dead-worker")).toBeInTheDocument();
		// Everything here is archived, so the row does not say so.
		expect(within(row!).queryByText("Terminated")).not.toBeInTheDocument();
		expect(within(row!).getByRole("link", { name: "PR #42 merged" })).toHaveAttribute(
			"href",
			"https://github.com/example/radic/pull/42",
		);
		// Only the selected row carries buttons; the others show their time.
		expect(within(row!).getByRole("button", { name: "Restore dead worker" })).toBeInTheDocument();
		expect(within(row!).getByRole("button", { name: "Delete dead worker permanently" })).toBeInTheDocument();
		expect(within(archive).queryByRole("button", { name: "Restore other worker" })).not.toBeInTheDocument();

		await userEvent.type(search, "#41");
		await waitFor(() => expect(within(archive).queryByText("other worker")).not.toBeInTheDocument());
		expect(within(archive).getByText("dead worker")).toBeInTheDocument();

		await userEvent.clear(search);
		await userEvent.type(search, "ao/other");
		await waitFor(() => expect(within(archive).queryByText("dead worker")).not.toBeInTheDocument());
		expect(within(archive).getByText("other worker")).toBeInTheDocument();

		await userEvent.clear(search);
		await userEvent.type(search, "nothing like this");
		expect(await within(archive).findByText("No results.")).toBeInTheDocument();

		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Archived sessions" })).not.toBeInTheDocument());
	});

	it("opens over any page from a request, without a board or navigation", async () => {
		workspaceQueryMock.mockReturnValue({
			data: twoProjectsWithArchives(),
			isError: false,
			isSuccess: true,
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ArchiveModalHost />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.queryByRole("dialog", { name: "Archived sessions" })).not.toBeInTheDocument();

		// Where Cmd+K was opened from; its own search is gone by the time the archive closes.
		const opener = document.createElement("button");
		opener.textContent = "opener";
		document.body.append(opener);

		// What the sidebar's menu and Cmd+K do.
		act(() => useUiStore.getState().openArchive({ projectId: "p1", query: "dead", returnFocus: opener }));

		const archive = await screen.findByRole("dialog", { name: "Archived sessions" });
		const search = within(archive).getByRole("combobox");
		expect(search).toHaveValue("dead");
		expect(await within(archive).findByText("dead worker")).toBeInTheDocument();
		expect(within(archive).queryByText("p2 worker")).not.toBeInTheDocument();
		expect(search).toHaveFocus();

		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Archived sessions" })).not.toBeInTheDocument());
		expect(useUiStore.getState().archiveModal).toBeNull();
		expect(navigateMock).not.toHaveBeenCalled();
		// Closing hands focus back to where the opener came from.
		await waitFor(() => expect(opener).toHaveFocus());
		opener.remove();
	});

	it("hides PR progress for a live merged session that has not actually terminated", () => {
		const liveMergedSession = terminatedSession({
			id: "s-live-merged",
			title: "live merged worker",
			status: "merged",
			isTerminated: false,
			kanbanColumn: "ready",
		});
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([liveMergedSession])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		const card = screen.getByText("live merged worker").closest<HTMLElement>("[data-testid='board-session-card']");
		expect(card).not.toBeNull();
		expect(within(card!).queryByTestId("session-pr-progress")).not.toBeInTheDocument();
	});

	it("opens the session that owns the PR a card waits on, not the card's own", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				boardSession({
					id: "s-485",
					title: "stacked worker",
					status: "idle",
					kanbanColumn: "ready",
					displayStatus: "Waiting on base PR",
					nextStep: "Waiting on #11991 (s-497) to land",
					nextStepLinks: [{ text: "#11991", url: "https://github.com/acme/app/pull/11991" }, { text: "s-497", session: "s-497" }],
				}),
				boardSession({ id: "s-497", title: "base worker", status: "idle" }),
			])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		const card = screen.getByText("stacked worker").closest<HTMLElement>("[data-testid='board-session-card']");
		await userEvent.click(within(card!).getByRole("button", { name: "s-497" }));
		expect(navigateMock).toHaveBeenCalledTimes(1);
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "p1", sessionId: "s-497" },
		});
	});

	it("restores a terminated session, refreshes workspace data, and opens the restored terminal", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([terminatedSession()])],
			isError: false,
			isSuccess: true,
		});
		const queryClient = renderBoard("p1");
		const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);

		await expandArchive();
		await userEvent.click(screen.getByRole("button", { name: "Restore dead worker" }));

		await waitFor(() =>
			expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/restore", {
				params: { path: { sessionId: "s-dead" } },
			}),
		);
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["workspaces"] });
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "p1", sessionId: "s-dead" },
		});
	});

	it("shows a toast when restore falls back to a saved-prompt conversation", async () => {
		postMock.mockResolvedValueOnce({ data: { restoreMode: "saved_prompt" } });
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([terminatedSession()])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		await expandArchive();
		await userEvent.click(screen.getByRole("button", { name: "Restore dead worker" }));

		await waitFor(() =>
			expect(notificationShowMock).toHaveBeenCalledWith(
				expect.objectContaining({
					title: "Started from saved prompt",
					body: expect.stringContaining("started a new conversation from the saved prompt"),
				}),
			),
		);
	});

	it("does not show a fallback toast when restore uses native resume", async () => {
		postMock.mockResolvedValueOnce({ data: { restoreMode: "native" } });
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([terminatedSession()])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		await expandArchive();
		await userEvent.click(screen.getByRole("button", { name: "Restore dead worker" }));

		await waitFor(() => expect(postMock).toHaveBeenCalled());
		expect(notificationShowMock).not.toHaveBeenCalled();
	});

	it("keeps the restoring row's spinner and disables Restore on the row selected next", async () => {
		let finishRestore: ((value: { data: Record<string, never> }) => void) | undefined;
		postMock.mockReturnValueOnce(
			new Promise((resolve) => {
				finishRestore = resolve;
			}),
		);
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([terminatedSession(), terminatedSession({ id: "s-other", title: "other worker" })])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		const archive = await expandArchive();
		await userEvent.click(screen.getByRole("button", { name: "Restore dead worker" }));
		await userEvent.click(within(archive).getByRole("combobox"));
		await userEvent.keyboard("{ArrowDown}");

		const restoringButton = screen.getByRole("button", { name: "Restore dead worker" });
		const otherButton = screen.getByRole("button", { name: "Restore other worker" });
		expect(restoringButton.querySelector("[data-spinning-icon]")).toHaveClass("animate-spin");
		expect(otherButton).toBeDisabled();
		// A disabled button takes no pointer events, so its click lands on the wrapper.
		fireEvent.click(otherButton.parentElement!);
		expect(navigateMock).not.toHaveBeenCalled();

		await act(async () => {
			finishRestore?.({ data: {} });
		});
	});

	it("opens the restore-unavailable dialog when a session is not resumable", async () => {
		postMock.mockResolvedValueOnce({ error: { code: "SESSION_NOT_RESUMABLE" } });
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([terminatedSession()])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		await expandArchive();
		await userEvent.click(screen.getByRole("button", { name: "Restore dead worker" }));

		expect(await screen.findByText("Session can no longer be restored")).toBeInTheDocument();
	});

	it("shows the archive's rows without fetching a PR summary for each", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions(Array.from({ length: 5 }, (_, index) => terminatedSession({ id: `s-${index}`, title: `archived ${index}` })))],
			isError: false,
			isSuccess: true,
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderBoardWithClient(queryClient, "p1");

		const archive = await expandArchive();
		expect(within(archive).getAllByTestId("session-archive-row")).toHaveLength(5);
		// Each row shows the PRs its session recorded; none starts its own
		// request (or a poll) for a live summary.
		const summaries = queryClient.getQueryCache().findAll({ queryKey: sessionScmSummaryQueryKey() });
		expect(summaries.every((query) => query.state.fetchStatus === "idle" && query.state.dataUpdateCount === 0 && query.state.errorUpdateCount === 0)).toBe(true);
		expect(within(archive).getAllByRole("link", { name: /^PR #\d+/ }).length).toBeGreaterThan(0);
	});

	it("shows an archive row error when restore fails", async () => {
		postMock.mockResolvedValueOnce({ error: { code: "RESTORE_FAILED", message: "boom" } });
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([terminatedSession()])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		await expandArchive();
		await userEvent.click(screen.getByRole("button", { name: "Restore dead worker" }));

		expect(await screen.findByText("Unable to restore session")).toBeInTheDocument();
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("opens an archived session from the archive without restoring it", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([terminatedSession()])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		const archive = await expandArchive();
		await userEvent.click(within(archive).getByText("dead worker"));

		expect(postMock).not.toHaveBeenCalled();
		expect(navigateMock).toHaveBeenCalledTimes(1);
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "p1", sessionId: "s-dead" },
		});
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Archived sessions" })).not.toBeInTheDocument());
	});

	it("restores the selected archived session with the keyboard", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([terminatedSession()])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		await expandArchive();
		await waitFor(() => expect(screen.getByText("dead worker").closest("[role='gridcell']")).toHaveAttribute("aria-selected", "true"));
		const mod = isMacPlatform() ? "Meta" : "Control";
		await userEvent.keyboard(`{${mod}>}{Enter}{/${mod}}`);

		await waitFor(() =>
			expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/restore", {
				params: { path: { sessionId: "s-dead" } },
			}),
		);
	});

	it("moves the archive selection through the list, with the search keeping focus", async () => {
		const sessions = Array.from({ length: 5 }, (_, index) =>
			terminatedSession({ id: `s-${index}`, title: `archived ${index}`, branch: `ao/archived-${index}`, prs: [], updatedAt: `2026-01-0${9 - index}T00:00:00Z` }),
		);
		workspaceQueryMock.mockReturnValue({ data: [workspaceWithSessions(sessions)], isError: false, isSuccess: true });
		renderBoard("p1");

		const archive = await expandArchive();
		const search = within(archive).getByRole("combobox");
		const grid = within(archive).getByRole("grid", { name: "Archived sessions" });
		const selected = () => within(grid).getAllByRole("gridcell").find((option) => option.getAttribute("aria-selected") === "true");
		const expectSelected = (title: string) => {
			const option = selected();
			expect(option).toHaveAccessibleName(title);
			expect(search).toHaveAttribute("aria-activedescendant", option?.id);
			expect(search).toHaveFocus();
			expect(within(grid).getAllByRole("gridcell").filter((row) => row.getAttribute("data-selected") === "true")).toHaveLength(1);
		};

		expectSelected("archived 0");
		// The first row is the ceiling.
		await userEvent.keyboard("{ArrowUp}");
		expectSelected("archived 0");
		await userEvent.keyboard("{ArrowDown}");
		expectSelected("archived 1");
		// Left and Right move the search's caret, never the selection.
		await userEvent.keyboard("{ArrowRight}{ArrowLeft}");
		expectSelected("archived 1");
		await userEvent.keyboard("{End}");
		expectSelected("archived 4");
		// The last row is the floor.
		await userEvent.keyboard("{ArrowDown}");
		expectSelected("archived 4");
		await userEvent.keyboard("{Home}");
		expectSelected("archived 0");

		// A new search starts again at its first result.
		await userEvent.keyboard("{End}");
		await userEvent.type(search, "archived");
		await waitFor(() => expectSelected("archived 0"));

		await userEvent.keyboard("{ArrowDown}{Enter}");
		expect(postMock).not.toHaveBeenCalled();
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "p1", sessionId: "s-1" },
		});
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Archived sessions" })).not.toBeInTheDocument());
	});

	it("selects the row under the pointer only when the pointer moves", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				terminatedSession({ id: "s-0", title: "archived 0", prs: [], updatedAt: "2026-01-03T00:00:00Z" }),
				terminatedSession({ id: "s-1", title: "archived 1", prs: [], updatedAt: "2026-01-02T00:00:00Z" }),
				terminatedSession({ id: "s-2", title: "archived 2", prs: [], updatedAt: "2026-01-01T00:00:00Z" }),
			])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		const archive = await expandArchive();
		const [first, second, third] = within(archive).getAllByRole("gridcell");
		const pointerMove = (target: HTMLElement, x: number, y: number) =>
			act(() => {
				target.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: x, clientY: y }));
			});

		pointerMove(within(third!).getByText("archived 2"), 10, 10);
		expect(third).toHaveAttribute("aria-selected", "true");
		await userEvent.keyboard("{ArrowUp}");
		expect(second).toHaveAttribute("aria-selected", "true");
		// A row scrolling under a still pointer does not take the selection back.
		pointerMove(within(third!).getByText("archived 2"), 10, 10);
		expect(second).toHaveAttribute("aria-selected", "true");
		pointerMove(within(first!).getByText("archived 0"), 12, 10);
		expect(first).toHaveAttribute("aria-selected", "true");
		expect(third).toHaveAttribute("aria-selected", "false");
	});

	it("tabs through the selected archive row's controls and deletes it with Mod+Backspace", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				terminatedSession({ updatedAt: "2026-01-02T00:00:00Z" }),
				terminatedSession({ id: "s-other", title: "other worker", branch: "ao/other", prs: [] }),
			])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		const archive = await expandArchive();
		const search = within(archive).getByRole("combobox");
		await userEvent.keyboard("{ArrowDown}");
		expect(within(archive).getByRole("gridcell", { name: "other worker" })).toHaveAttribute("aria-selected", "true");

		// Tab walks only the selected row: restore, delete, then the close button.
		await userEvent.tab();
		expect(screen.getByRole("button", { name: "Restore other worker" })).toHaveFocus();
		await userEvent.tab();
		expect(screen.getByRole("button", { name: "Delete other worker permanently" })).toHaveFocus();
		await userEvent.tab();
		expect(within(archive).getByRole("button", { name: "Close" })).toHaveFocus();
		await userEvent.tab();
		expect(search).toHaveFocus();
		await userEvent.tab({ shift: true });
		expect(within(archive).getByRole("button", { name: "Close" })).toHaveFocus();
		await userEvent.tab({ shift: true });
		expect(screen.getByRole("button", { name: "Delete other worker permanently" })).toHaveFocus();

		// An arrow from a row's control moves the selection and hands focus back to the search.
		await userEvent.keyboard("{ArrowUp}");
		expect(search).toHaveFocus();
		expect(within(archive).getByRole("gridcell", { name: "dead worker" })).toHaveAttribute("aria-selected", "true");

		// With text before the caret, Mod+Backspace is still the search's own editing.
		const mod = isMacPlatform() ? "Meta" : "Control";
		await userEvent.type(search, "worker");
		await userEvent.keyboard(`{${mod}>}{Backspace}{/${mod}}`);
		expect(screen.queryByRole("dialog", { name: "Delete this session permanently?" })).not.toBeInTheDocument();
		await userEvent.clear(search);

		await userEvent.keyboard(`{${mod}>}{Backspace}{/${mod}}`);
		const confirm = await screen.findByRole("dialog", { name: "Delete this session permanently?" });
		expect(confirm).toBeInTheDocument();
		expect(navigateMock).not.toHaveBeenCalled();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("ignores archive keys while an IME is composing", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				terminatedSession({ updatedAt: "2026-01-02T00:00:00Z" }),
				terminatedSession({ id: "s-other", title: "other worker", branch: "ao/other", prs: [] }),
			])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		const archive = await expandArchive();
		const search = within(archive).getByRole("combobox");
		fireEvent.keyDown(search, { key: "ArrowDown", isComposing: true });
		fireEvent.keyDown(search, { key: "Enter", isComposing: true });
		expect(within(archive).getByRole("gridcell", { name: "dead worker" })).toHaveAttribute("aria-selected", "true");
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("confirms before deleting an archived session from the archive", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([terminatedSession()])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		const archive = await expandArchive();
		await userEvent.click(within(archive).getByRole("button", { name: "Delete dead worker permanently" }));

		expect(await screen.findByRole("dialog", { name: "Delete this session permanently?" })).toBeInTheDocument();
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("renames an archived session from the list's one right-click menu, for the row it opened on", async () => {
		const user = userEvent.setup();
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				terminatedSession({ updatedAt: "2026-01-02T00:00:00Z" }),
				terminatedSession({ id: "s-other", title: "other worker", branch: "ao/other", prs: [] }),
			])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		const archive = await expandArchive();
		fireEvent.contextMenu(within(archive).getByText("other worker"));
		await user.click(await screen.findByRole("menuitem", { name: "Rename other worker" }));
		const dialog = await screen.findByRole("dialog", { name: "Rename other worker" });
		const input = within(dialog).getByRole("textbox", { name: "Rename other worker" });
		await user.clear(input);
		await user.type(input, "renamed worker");
		await user.click(within(dialog).getByRole("button", { name: "Rename" }));

		await waitFor(() => expect(patchMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}", {
			params: { path: { sessionId: "s-other" } },
			body: { displayName: "renamed worker" },
		}));
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("ignores restore completion after the archive closes", async () => {
		let finishRestore: ((value: { data: Record<string, never> }) => void) | undefined;
		postMock.mockReturnValueOnce(
			new Promise((resolve) => {
				finishRestore = resolve;
			}),
		);
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([terminatedSession()]),
				{
					id: "p2",
					name: "other",
					path: "/tmp/other",
					sessions: [],
				},
			],
			isError: false,
			isSuccess: true,
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderBoardWithClient(queryClient, "p1");

		await expandArchive();
		await userEvent.click(screen.getByRole("button", { name: "Restore dead worker" }));

		// Closed, the modal no longer stands for where the user is.
		act(() => useUiStore.getState().closeArchive());
		await act(async () => {
			finishRestore?.({ data: {} });
		});

		expect(navigateMock).not.toHaveBeenCalled();
		expect(screen.queryByText("Session can no longer be restored")).not.toBeInTheDocument();
	});

	it("ignores restore-unavailable completion after the archive closes", async () => {
		let finishRestore: ((value: { error: { code: string } }) => void) | undefined;
		postMock.mockReturnValueOnce(
			new Promise((resolve) => {
				finishRestore = resolve;
			}),
		);
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([terminatedSession()]),
				{
					id: "p2",
					name: "other",
					path: "/tmp/other",
					sessions: [],
				},
			],
			isError: false,
			isSuccess: true,
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderBoardWithClient(queryClient, "p1");

		await expandArchive();
		await userEvent.click(screen.getByRole("button", { name: "Restore dead worker" }));

		// Closed, the modal no longer stands for where the user is.
		act(() => useUiStore.getState().closeArchive());
		await act(async () => {
			finishRestore?.({ error: { code: "SESSION_NOT_RESUMABLE" } });
		});

		expect(navigateMock).not.toHaveBeenCalled();
		expect(screen.queryByText("Session can no longer be restored")).not.toBeInTheDocument();
	});

	it("closes when the user moves to another page, and drops a restore still running", async () => {
		let finishRestore: ((value: { data: Record<string, never> }) => void) | undefined;
		postMock.mockReturnValueOnce(
			new Promise((resolve) => {
				finishRestore = resolve;
			}),
		);
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([terminatedSession()])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		await expandArchive();
		await userEvent.click(screen.getByRole("button", { name: "Restore dead worker" }));

		const navigateAway = (pathChanged: boolean) => act(() => {
			for (const listener of [...routerListeners]) listener({ pathChanged });
		});
		// The same page with new search params is not leaving it.
		navigateAway(false);
		expect(screen.getByRole("dialog", { name: "Archived sessions" })).toBeInTheDocument();

		// A shortcut, history or a notification moving to another page.
		navigateAway(true);
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Archived sessions" })).not.toBeInTheDocument());
		expect(useUiStore.getState().archiveModal).toBeNull();
		await act(async () => {
			finishRestore?.({ data: {} });
		});
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("keeps a live merged session in the finished lane and opens its card without restore", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "s-merged", title: "merged worker", status: "merged" })])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		const finishedLane = screen.getByRole("region", { name: "Finished sessions" });
		expect(within(finishedLane).getByText("Finished")).toHaveClass("text-status-merged");
		expect(within(finishedLane).getByText("merged worker")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^Archived sessions, \d+$/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Restore merged worker" })).not.toBeInTheDocument();

		await userEvent.click(screen.getByText("merged worker"));

		expect(postMock).not.toHaveBeenCalled();
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "p1", sessionId: "s-merged" },
		});
	});

	it("groups lanes by the daemon's Kanban column, not by display status", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					// Both are "working" on the card; only the column decides the lane.
					boardSession({
						id: "s-validating",
						title: "validating worker",
						status: "working",
						kanbanColumn: "validating",
					}),
					boardSession({
						id: "s-building",
						title: "building worker",
						status: "working",
						kanbanColumn: "building",
					}),
					// Mergeable on the card, but the daemon says it needs attention.
					boardSession({
						id: "s-needs-attention",
						title: "attention worker",
						status: "mergeable",
						kanbanColumn: "needs_attention",
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		const lane = (label: string) => screen.getByLabelText(label);
		expect(within(lane("Working sessions")).getByText("building worker")).toBeInTheDocument();
		expect(within(lane("Validating sessions")).getByText("validating worker")).toBeInTheDocument();
		expect(within(lane("Needs attention sessions")).getByText("attention worker")).toBeInTheDocument();
		expect(within(lane("Ready to merge sessions")).queryByText("attention worker")).toBeNull();
	});

	it("renders the daemon's display status on the card", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-ci",
						title: "ci worker",
						status: "ci_failed",
						kanbanColumn: "validating",
						displayStatus: "Fixing CI failures",
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		expect(screen.getByText("Fixing CI failures")).toBeInTheDocument();
		expect(screen.queryByText("CI failed")).not.toBeInTheDocument();
	});

	it("highlights every user-attention status while leaving ordinary cards neutral", () => {
		const attentionStatuses = [
			"ci_failed",
			"changes_requested",
		] as const;
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					...attentionStatuses.map((status) =>
						boardSession({
							id: `s-${status}`,
							kanbanColumn: "building",
							status,
							title: `${status} worker`,
						}),
					),
					boardSession({ id: "s-idle", title: "idle worker", status: "idle" }),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		for (const status of attentionStatuses) {
			const card = screen
				.getByText(`${status} worker`)
				.closest('[data-testid="board-session-card"]');
			expect(card).toHaveClass(
				"animate-attention-card-pulse",
				"border-status-needs-you",
				"bg-[color-mix(in_srgb,var(--color-status-needs-you)_8%,var(--color-surface))]",
			);
		}

		const ordinaryCard = screen
			.getByText("idle worker")
			.closest('[data-testid="board-session-card"]');
		expect(ordinaryCard).toHaveClass("border-border", "bg-surface");
		expect(ordinaryCard).not.toHaveClass("animate-attention-card-pulse");
	});

	// Mixed-version upgrade: an older daemon sends no kanbanColumn at all. Cards
	// must land on the lanes their status implies, not pile into the leftmost one.
	it("keeps an older daemon's sessions in their status-implied lanes", () => {
		const legacy = (id: string, title: string, status: WorkspaceSession["status"]): WorkspaceSession => {
			const session = boardSession({ id, title, status });
			delete session.kanbanColumn;
			return session;
		};
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					legacy("s-ready", "legacy ready worker", "mergeable"),
					legacy("s-action", "legacy action worker", "changes_requested"),
					legacy("s-review", "legacy review worker", "review_pending"),
					legacy("s-working", "legacy working worker", "working"),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		const lane = (label: string) => screen.getByLabelText(label);
		expect(within(lane("Working sessions")).getByText("legacy working worker")).toBeInTheDocument();
		expect(within(lane("Validating sessions")).getByText("legacy review worker")).toBeInTheDocument();
		expect(within(lane("Needs attention sessions")).getByText("legacy action worker")).toBeInTheDocument();
		expect(within(lane("Ready to merge sessions")).getByText("legacy ready worker")).toBeInTheDocument();
	});

	it("orders the lanes building, validating, needs attention, ready to merge, then finished", () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "s-one", title: "worker one", status: "idle" })])],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		expect(screen.getAllByTestId("board-column").map((column) => column.dataset.column)).toEqual([
			"building",
			"validating",
			"needs_attention",
			"ready",
			"finished",
		]);
	});

	it("hides the scrollbar on every Kanban lane", () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({ id: "s-idle", title: "idle worker", status: "idle" }),
					boardSession({ id: "s-working", title: "working worker", status: "working" }),
					boardSession({ id: "s-action", title: "action worker", status: "needs_input" }),
					boardSession({ id: "s-review", title: "review worker", status: "review_pending" }),
					boardSession({ id: "s-ready", title: "ready worker", status: "mergeable" }),
					boardSession({ id: "s-merged", title: "merged worker", status: "merged" }),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		const laneScrollers = screen
			.getAllByTestId("board-column")
			.flatMap((column) => Array.from(column.querySelectorAll<HTMLElement>(".overflow-y-auto")));
		expect(laneScrollers).toHaveLength(5);
		for (const scroller of laneScrollers) {
			expect(scroller).toHaveClass("scrollbar-none", "overflow-y-auto");
		}
	});

	it("archives a terminated merged runtime without duplicating it in the finished lane", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({ id: "s-live-merged", title: "live merged worker", status: "merged" }),
					terminatedSession({ id: "s-archived-merged", title: "archived merged worker", status: "merged" }),
				]),
			],
			isError: false,
			isSuccess: true,
		});

		renderBoard("p1");

		const finishedLane = screen.getByRole("region", { name: "Finished sessions" });
		expect(within(finishedLane).getByText("live merged worker")).toBeInTheDocument();
		expect(within(finishedLane).queryByText("archived merged worker")).not.toBeInTheDocument();

		const archive = await expandArchive();
		const archivedMergedRow = within(archive)
			.getByText("archived merged worker")
			.closest<HTMLElement>("[role='gridcell']");
		expect(archivedMergedRow).not.toBeNull();
		expect(
			within(archivedMergedRow!).queryByRole("button", { name: "Archive archived merged worker" }),
		).not.toBeInTheDocument();
		expect(within(archive).getByRole("button", { name: "Restore archived merged worker" })).toBeInTheDocument();
	});

	it("asks for confirmation when terminating an ordinary live session from its card", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "s-idle", title: "idle worker", status: "idle" })])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		await userEvent.click(screen.getByRole("button", { name: "Archive idle worker" }));

		expect(navigateMock).not.toHaveBeenCalled();
		expect(screen.getByRole("dialog", { name: "Are you sure you want to archive this session?" })).toBeInTheDocument();
	});

	it("returns focus to the archive control after backing out of the confirm", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "s-merged", title: "merged worker", status: "merged" })])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		await userEvent.click(screen.getByRole("button", { name: "Archive merged worker" }));
		await screen.findByRole("dialog");
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

		// Radix aims close-time focus at a DialogTrigger; these confirms open
		// programmatically, so without an explicit restore the keyboard user is
		// stranded on <body> instead of the control they came from.
		expect(screen.getByRole("button", { name: "Archive merged worker" })).toHaveFocus();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("closes the card's archive confirm on the first Escape", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "s-merged", title: "merged worker", status: "merged" })])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		await userEvent.click(screen.getByRole("button", { name: "Archive merged worker" }));
		await screen.findByRole("dialog");

		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	});

	it("terminates a live merged session from its card without opening the session", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "s-merged", title: "merged worker", status: "merged" })])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		const terminateButton = screen.getByRole("button", { name: "Archive merged worker" });
		expect(terminateButton).toHaveClass("opacity-100");
		expect(terminateButton).not.toHaveClass("opacity-0");
		await userEvent.click(terminateButton);
		expect(navigateMock).not.toHaveBeenCalled();
		const dialog = screen.getByRole("dialog", { name: "Are you sure you want to archive this session?" });
		await userEvent.click(within(dialog).getByRole("button", { name: "Confirm, archive session" }));

		await waitFor(() =>
			expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/kill", {
				params: { path: { sessionId: "s-merged" } },
			}),
		);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("keeps only the targeted card disabled while its termination is pending", async () => {
		let finishKill!: (value: { data: { ok: boolean; sessionId: string }; error: undefined }) => void;
		postMock.mockReturnValueOnce(
			new Promise((resolve) => {
				finishKill = resolve;
			}),
		);
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({ id: "s-one", title: "worker one", status: "working" }),
					boardSession({ id: "s-two", title: "worker two", status: "merged" }),
				]),
			],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		await userEvent.click(screen.getByRole("button", { name: "Archive worker one" }));
		await userEvent.click(
			within(screen.getByRole("dialog")).getByRole("button", { name: "Confirm, archive session" }),
		);

		expect(screen.getByRole("button", { name: "Archiving worker one" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Archiving worker one" })).toHaveClass("opacity-100");
		expect(screen.getByRole("button", { name: "Archive worker two" })).toBeEnabled();
		expect(postMock).toHaveBeenCalledTimes(1);

		finishKill({ data: { ok: true, sessionId: "s-one" }, error: undefined });
		await waitFor(() => expect(screen.getByRole("button", { name: "Archive worker one" })).toBeEnabled());
	});

	it("keeps the merged-card confirmation dismissed and surfaces termination failures", async () => {
		postMock.mockResolvedValueOnce({ error: { message: "runtime failed" }, response: { status: 500 } });
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "s-merged", title: "merged worker", status: "merged" })])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		await userEvent.click(screen.getByRole("button", { name: "Archive merged worker" }));
		await userEvent.click(
			within(screen.getByRole("dialog")).getByRole("button", { name: "Confirm, archive session" }),
		);

		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		const alerts = await screen.findAllByRole("alert");
		expect(alerts.some((alert) => alert.textContent?.includes("Failed to terminate session (500)"))).toBe(true);
		expect(screen.getByRole("button", { name: "Archive merged worker" })).toBeEnabled();
	});

	it("shows a folder-missing banner when the project root no longer exists on disk", () => {
		workspaceQueryMock.mockReturnValue({
			data: [{ ...workspaceWithSessions([]), folderMissing: true }],
		});
		renderBoard("p1");
		expect(screen.getByText(appI18n.t("home.folderMissing"))).toBeInTheDocument();
	});

	it("does not show the folder-missing banner when the project folder exists", () => {
		workspaceQueryMock.mockReturnValue({
			data: [{ ...workspaceWithSessions([]), folderMissing: false }],
		});
		renderBoard("p1");
		expect(screen.queryByText(appI18n.t("home.folderMissing"))).not.toBeInTheDocument();
	});
});

describe("SessionsBoard artifacts", () => {
	beforeEach(() => {
		useUiStore.setState({ inspectorSessions: {}, workspaceFileOpenRequest: null });
	});

	const artifact = (name: string, updatedAt: string, kind: "html" | "markdown" = "markdown") => ({
		kind,
		name,
		path: `out/${name}`,
		size: 10,
		updatedAt,
	});

	it("shows only the latest artifacts and opens the session with the clicked one", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-art",
						title: "Write the report",
						status: "working",
						outputType: "artifact",
						artifactFiles: [
							artifact("old.md", "2026-01-01T00:00:00Z"),
							artifact("newest.html", "2026-01-03T00:00:00Z", "html"),
							artifact("middle.md", "2026-01-02T00:00:00Z"),
							artifact("oldest.md", "2025-12-01T00:00:00Z"),
						],
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		const list = await screen.findByTestId("board-session-artifacts");
		const links = within(list).getAllByRole("button", { name: /^Open artifact / });
		expect(links.map((link) => link.textContent)).toEqual(["newest.html", "middle.md"]);
		expect(list).toHaveTextContent("+2 more");

		await userEvent.click(screen.getByRole("button", { name: "Open artifact middle.md" }));

		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({
			sessionId: "s-art",
			path: "out/middle.md",
			source: "artifact",
		});
		expect(navigateMock).toHaveBeenCalledTimes(1);
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "p1", sessionId: "s-art" },
		});
	});

	it.each([3, 10, 12])("expands and collapses %i artifacts in place, capped at ten", async (count) => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({
				id: "s-art",
				title: "Write the report",
				status: "working",
				outputType: "artifact",
				artifactFiles: Array.from({ length: count }, (_, index) =>
					artifact(`file-${String(index + 1).padStart(2, "0")}.md`, "2026-01-01T00:00:00Z")),
			})])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		const list = await screen.findByTestId("board-session-artifacts");
		const more = within(list).getByRole("button", { name: `+${count - 2} more` });
		expect(more).toHaveAttribute("aria-expanded", "false");
		more.focus();
		await userEvent.keyboard("{Enter}");

		expect(more).toHaveAttribute("aria-expanded", "true");
		expect(document.getElementById(more.getAttribute("aria-controls")!)).toBeInTheDocument();
		expect(within(list).getAllByRole("button", { name: /^Open artifact / })).toHaveLength(Math.min(count, 10));
		expect(navigateMock).not.toHaveBeenCalled();
		expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();

		if (count > 10) {
			await userEvent.click(within(list).getByRole("button", { name: "Open in inspector" }));
			// SessionView initializes the inspector when navigation mounts a session.
			useUiStore.getState().initializeInspectorSession("s-art", false, true);
			expect(useUiStore.getState().inspectorSessions["s-art"]).toMatchObject({
				initialized: true, isOpen: true, view: "artifacts",
			});
			expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
			expect(navigateMock).toHaveBeenCalledTimes(1);
		} else {
			expect(within(list).queryByRole("button", { name: "Open in inspector" })).not.toBeInTheDocument();
		}

		await userEvent.click(within(list).getByRole("button", { name: "Show less" }));
		expect(within(list).getAllByRole("button", { name: /^Open artifact / })).toHaveLength(2);
		expect(more).toHaveAttribute("aria-expanded", "false");
	});

	it.each([1, 2])("shows %i artifacts without expansion controls", async (count) => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({
				id: "s-art", title: "Write the report", status: "working", outputType: "artifact",
				artifactFiles: Array.from({ length: count }, (_, index) => artifact(`file-${index}.md`, "2026-01-01T00:00:00Z")),
			})])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");
		const list = await screen.findByTestId("board-session-artifacts");
		expect(within(list).getAllByRole("button")).toHaveLength(count);
		expect(within(list).queryByRole("button", { name: /more|Show less|Open in inspector/ })).not.toBeInTheDocument();
	});

	it.each(["pointer", "keyboard"])("suppresses previews after expansion until intentional %s interaction", async (interaction) => {
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({
				id: "s-art", title: "Write the report", status: "working", outputType: "artifact",
				artifactFiles: ["a.md", "b.md", "c.md"].map((name) => artifact(name, "2026-01-01T00:00:00Z")),
			})])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");
		await userEvent.click(await screen.findByRole("button", { name: "+1 more" }));
		const row = screen.getByRole("button", { name: "Open artifact c.md" });
		fireEvent.pointerOver(row, { pointerType: "mouse", clientX: 0, clientY: 0 });
		fireEvent.pointerMove(row, { pointerType: "mouse", clientX: 0, clientY: 0 });
		await act(() => new Promise((resolve) => setTimeout(resolve, 350)));
		expect(screen.queryByRole("status", { name: "c.md" })).not.toBeInTheDocument();

		if (interaction === "pointer") {
			fireEvent.pointerMove(row, { pointerType: "mouse", clientX: 10, clientY: 10 });
			expect(screen.queryByRole("status", { name: "c.md" })).not.toBeInTheDocument();
			await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
			fireEvent.pointerMove(row, { pointerType: "mouse", clientX: 20, clientY: 20 });
			await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
			expect(screen.queryByRole("status", { name: "c.md" })).not.toBeInTheDocument();
		} else {
			fireEvent.focus(row);
		}
		expect(await screen.findByRole("status", { name: "c.md" })).toBeInTheDocument();
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("orders artifacts with equal or unparseable timestamps by path", () => {
		const latest = latestSessionArtifacts(
			[
				artifact("b.md", "2026-01-01T00:00:00Z"),
				artifact("bad.md", "not-a-date"),
				artifact("a.md", "2026-01-01T00:00:00Z"),
			],
			3,
		);
		expect(latest.map((file) => file.name)).toEqual(["a.md", "b.md", "bad.md"]);
	});

	it("shows no artifacts for sessions whose output is not artifacts", async () => {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({
						id: "s-pr",
						title: "Fix the bug",
						status: "working",
						artifactFiles: [artifact("notes.md", "2026-01-01T00:00:00Z")],
					}),
				]),
			],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		await screen.findByText("Fix the bug");
		expect(screen.queryByTestId("board-session-artifacts")).not.toBeInTheDocument();
	});
});

describe("SessionsBoard search", () => {
	function searchableBoard() {
		workspaceQueryMock.mockReturnValue({
			data: [
				workspaceWithSessions([
					boardSession({ id: "ao-12", title: "Fix login redirect", status: "working", branch: "ao/login-fix" }),
					boardSession({
						id: "ao-13",
						title: "Theme picker",
						status: "review_pending",
						prs: [{ url: "https://github.com/example/radic/pull/812", number: 812, state: "open", ci: "passing", review: "pending" } as WorkspaceSession["prs"][number]],
					}),
					boardSession({ id: "ao-14", title: "Board search", status: "mergeable" }),
					terminatedSession(),
				]),
			],
			isError: false,
			isSuccess: true,
		});
	}

	const searchField = () => screen.getByRole("searchbox", { name: "Search through board" });

	async function search(query: string) {
		await userEvent.type(searchField(), query);
	}

	it("narrows the cards in place by title, session id, branch and PR number", async () => {
		searchableBoard();
		renderBoard("p1");
		expect(screen.getAllByTestId("board-session-card")).toHaveLength(3);

		await search("login");
		await waitFor(() => expect(screen.getAllByTestId("board-session-card")).toHaveLength(1));
		const lane = screen.getByText("Fix login redirect").closest('[data-testid="board-column"]') as HTMLElement;
		expect(lane).toHaveAttribute("data-column", toKanbanColumn(undefined, "working"));
		// Lanes stay, with counts for what is shown; the archive stays reachable.
		expect(screen.getAllByTestId("board-column")).toHaveLength(5);
		expect(screen.getByRole("button", { name: /^Archived sessions, 1$/ })).toBeInTheDocument();

		const field = searchField();
		for (const [query, title] of [["ao-14", "Board search"], ["#812", "Theme picker"], ["ao/login-fix", "Fix login redirect"]] as const) {
			await userEvent.clear(field);
			await userEvent.type(field, query);
			await waitFor(() => expect(screen.getAllByTestId("board-session-card")).toHaveLength(1));
			expect(screen.getByText(title)).toBeInTheDocument();
		}
	});

	it("shows a no-match state whose Clear search restores the board", async () => {
		searchableBoard();
		renderBoard("p1");

		await search("nothing-like-this");
		expect(await screen.findByText("No sessions match “nothing-like-this”")).toBeInTheDocument();
		expect(screen.queryAllByTestId("board-session-card")).toHaveLength(0);

		await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
		await waitFor(() => expect(screen.getAllByTestId("board-session-card")).toHaveLength(3));
		expect(screen.queryByTestId("board-search-empty")).not.toBeInTheDocument();
		await waitFor(() => expect(searchField()).toHaveFocus());
	});

	it("keeps the field on screen, unfocused, before any search", () => {
		searchableBoard();
		renderBoard("p1");

		expect(searchField()).toHaveAttribute("placeholder", "Search through board");
		expect(searchField()).not.toHaveFocus();
	});

	it("focuses the field on Cmd/Ctrl+F", async () => {
		searchableBoard();
		renderBoard("p1");
		const mac = isMacPlatform();
		// jsdom lays nothing out; the board only claims the chord for a field on screen.
		Object.defineProperty(searchField(), "getClientRects", { configurable: true, value: () => [{ top: 0, bottom: 30 }] });

		fireEvent.keyDown(window, { key: "f", code: "KeyF", metaKey: mac, ctrlKey: !mac });
		await waitFor(() => expect(searchField()).toHaveFocus());

		// Another text field keeps the chord for its own editing.
		const other = document.createElement("textarea");
		document.body.append(other);
		other.focus();
		fireEvent.keyDown(other, { key: "f", code: "KeyF", metaKey: mac, ctrlKey: !mac });
		expect(other).toHaveFocus();
		other.remove();
	});

	it("clears on Escape", async () => {
		searchableBoard();
		renderBoard("p1");

		await search("theme");
		await waitFor(() => expect(screen.getAllByTestId("board-session-card")).toHaveLength(1));
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.getAllByTestId("board-session-card")).toHaveLength(3));
		expect(searchField()).toHaveValue("");
		expect(searchField()).toHaveFocus();
		await userEvent.keyboard("{Escape}");
		expect(searchField()).not.toHaveFocus();
	});

	it("starts each project's board unfiltered", async () => {
		const [p1] = twoProjectsWithArchives();
		workspaceQueryMock.mockReturnValue({
			data: [
				{ ...p1, sessions: [boardSession({ id: "ao-12", title: "Fix login redirect", status: "working" })] },
				{ id: "p2", name: "other", path: "/tmp/other", kind: "single_repo", sessions: [boardSession({ id: "ao-20", title: "Other work", status: "working", workspaceId: "p2", workspaceName: "other" })] },
			],
			isError: false,
			isSuccess: true,
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = renderBoardWithClient(queryClient, "p1");

		await search("nothing-like-this");
		await screen.findByTestId("board-search-empty");

		view.rerender(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<SessionsBoard projectId="p2" />
					<ArchiveModalHost />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		await waitFor(() => expect(screen.getAllByTestId("board-session-card")).toHaveLength(1));
		expect(screen.getByText("Other work")).toBeInTheDocument();
		expect(searchField()).toHaveValue("");
	});
});

/** p1 ("radic") and p2 ("other"), each with one archived worker. */
function twoProjectsWithArchives(): WorkspaceSummary[] {
	return [
		workspaceWithSessions([terminatedSession()]),
		{
			id: "p2",
			name: "other",
			path: "/tmp/other",
			kind: "single_repo",
			sessions: [terminatedSession({ id: "s-p2", workspaceId: "p2", workspaceName: "other", title: "p2 worker", branch: "ao/p2-worker", prs: [] })],
		},
	];
}

function workspaceWithSessions(sessions: WorkspaceSession[]): WorkspaceSummary {
	return {
		id: "p1",
		name: "radic",
		path: "/tmp/radic",
		kind: "single_repo",
		sessions,
	};
}

function boardSession(
	overrides: Pick<WorkspaceSession, "id" | "title" | "status"> & Partial<WorkspaceSession>,
): WorkspaceSession {
	return {
		workspaceId: "p1",
		workspaceName: "radic",
		provider: "claude-code",
		branch: `ao/${overrides.id}`,
		kanbanColumn: toKanbanColumn(undefined, overrides.status),
		updatedAt: "2026-01-01T00:00:00Z",
		prs: [],
		...overrides,
	};
}

function terminatedSession(overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return {
		id: "s-dead",
		workspaceId: "p1",
		workspaceName: "radic",
		title: "dead worker",
		issueId: "github:INT-17",
		provider: "claude-code",
		kind: "worker",
		branch: "ao/dead-worker",
		status: "terminated",
		kanbanColumn: "archive",
		isTerminated: true,
		updatedAt: "2026-01-01T00:00:00Z",
		prs: [
			{
				url: "https://github.com/example/radic/pull/42",
				number: 42,
				state: "merged",
				ci: "passing",
				review: "approved",
				mergeability: "mergeable",
				reviewComments: false,
				updatedAt: "2026-01-01T00:00:00Z",
			},
		],
		...overrides,
	};
}

describe("SessionsBoard graph view", () => {
	it("shows a project whose only live session is its orchestrator, not the empty board", async () => {
		act(() => useViewPreferencesStore.getState().setBoardView("graph"));
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([boardSession({ id: "p1-orchestrator", title: "the orchestrator", status: "working", kind: "orchestrator" })])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");
		expect(within(await screen.findByTestId("session-graph")).getByText("the orchestrator")).toBeInTheDocument();
		act(() => useViewPreferencesStore.getState().setBoardView("lanes"));
	});

	it("shows each session's board card under the session whose PR it waits on, linked, and opens a session from its card", async () => {
		const openPR = (number: number) => ({ url: `https://github.com/acme/repo/pull/${number}`, number, state: "open", ci: "passing", review: "approved", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-01-01T00:00:00Z" }) as WorkspaceSession["prs"][number];
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				boardSession({ id: "p1-orchestrator", title: "the orchestrator", status: "working", kind: "orchestrator" }),
				// Archived, but its open PR still holds the child up.
				boardSession({ id: "s-base", title: "base worker", status: "terminated", kind: "worker", isTerminated: true, kanbanColumn: "archive", prs: [openPR(41)] }),
				boardSession({
					id: "s-child",
					title: "child worker",
					status: "working",
					kind: "worker",
					// The orchestrator started it; that is not a link here.
					parentSessionId: "p1-orchestrator",
					blockedBy: [{ number: 41, url: "https://github.com/acme/repo/pull/41", session: "s-base" }],
					prs: [openPR(42)],
				}),
				// A bot's session stays in the Bots section, as in the lanes.
				boardSession({ id: "s-bot", title: "bot worker", status: "working", kind: "worker", botId: "bot-1", blockedBy: [{ number: 41, url: "https://github.com/acme/repo/pull/41" }] }),
			])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		expect(screen.getByTestId("board-topbar-label")).toHaveTextContent("Board");
		await userEvent.click(screen.getByRole("button", { name: "Graph" }));
		const graph = await screen.findByTestId("session-graph");
		expect(screen.getByTestId("board-topbar-label")).toHaveTextContent("Graph");
		const cardOf = (title: string) => within(graph).getByText(title).closest<HTMLElement>('[data-testid="board-session-card"]')!;
		const nodeOf = (title: string) => cardOf(title).closest<HTMLElement>("[data-graph-node]")!;
		expect(within(graph).getAllByTestId("board-session-card")).toHaveLength(3);
		expect(within(graph).queryByText("bot worker")).not.toBeInTheDocument();
		// The blocker sits a row above the session it holds up, in one group, with a line between them.
		expect(nodeOf("base worker").closest("li")).toBe(nodeOf("child worker").closest("li"));
		expect(nodeOf("base worker").parentElement).not.toBe(nodeOf("child worker").parentElement);
		expect(nodeOf("base worker").compareDocumentPosition(nodeOf("child worker")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(nodeOf("the orchestrator").closest("li")).not.toBe(nodeOf("child worker").closest("li"));
		const link = graph.querySelector('[data-blocker-link="s-base s-child"]');
		expect(link).not.toBeNull();
		expect(graph.querySelectorAll("[data-blocker-link]")).toHaveLength(1);
		// Pointing at a card lights the chain it is part of.
		fireEvent.pointerEnter(nodeOf("child worker"));
		expect(link).toHaveAttribute("data-lit", "true");
		fireEvent.pointerLeave(nodeOf("child worker"));
		expect(link).not.toHaveAttribute("data-lit");
		// The daemon does not rename an orchestrator, so its card offers no rename.
		fireEvent.contextMenu(cardOf("the orchestrator"));
		expect(await screen.findByRole("menuitem", { name: /^Rename/ })).toHaveAttribute("aria-disabled", "true");
		await userEvent.keyboard("{Escape}");
		// The lanes' card, with its PR.
		expect(within(cardOf("child worker")).getByText("#42")).toBeInTheDocument();
		expect(within(graph).queryByRole("status")).not.toBeInTheDocument();
		// The board's search stays, as on the lanes.
		expect(screen.getByRole("searchbox", { name: "Search through board" })).toBeInTheDocument();

		// Zoom: the controls step and reset it, and Cmd + scroll zooms by the wheel's factor.
		const chart = within(graph).getByRole("list", { name: "Graph" });
		await userEvent.click(within(graph).getByRole("button", { name: "Zoom in" }));
		expect(within(graph).getByRole("button", { name: "Reset zoom" })).toHaveTextContent("110%");
		expect(chart.style.getPropertyValue("--graph-zoom")).toBe("1.1");
		await userEvent.click(within(graph).getByRole("button", { name: "Reset zoom" }));
		expect(chart.style.getPropertyValue("--graph-zoom")).toBe("1");
		fireEvent.wheel(chart.parentElement!, { deltaY: -100, metaKey: true });
		expect(within(graph).getByRole("button", { name: "Reset zoom" })).toHaveTextContent("128%");
		fireEvent.wheel(chart.parentElement!, { deltaY: -100 });
		expect(within(graph).getByRole("button", { name: "Reset zoom" })).toHaveTextContent("128%");
		await userEvent.click(within(graph).getByRole("button", { name: "Reset zoom" }));

		await userEvent.click(within(graph).getByText("child worker"));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "p1", sessionId: "s-child" },
		});
		// The choice is kept for the next visit; put the default back for other tests.
		expect(useViewPreferencesStore.getState().boardView).toBe("graph");
		act(() => useViewPreferencesStore.getState().setBoardView("lanes"));
	});

	it("lists each session's card under the session whose PR it waits on in the Gantt view, as wide as its PRs' cached sizes", async () => {
		const pr = (number: number, size: { additions: number; deletions: number }, state: "open" | "closed" = "open") =>
			({ url: `https://github.com/acme/repo/pull/${number}`, number, state, ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-01-01T00:00:00Z", ...size }) as WorkspaceSession["prs"][number];
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				boardSession({ id: "s-parent", title: "parent worker", status: "working", kind: "worker", createdAt: "2026-01-01T00:00:00Z", prs: [pr(1, { additions: 10, deletions: 0 })] }),
				boardSession({ id: "s-other", title: "other blocker", status: "working", kind: "worker", createdAt: "2026-01-01T00:00:30Z", prs: [pr(5, { additions: 1, deletions: 0 })] }),
				boardSession({
					id: "s-child", title: "child worker", status: "working", kind: "worker", createdAt: "2026-01-01T00:01:00Z",
					blockedBy: [{ number: 1, url: "https://github.com/acme/repo/pull/1" }, { number: 5, url: "https://github.com/acme/repo/pull/5" }],
					// A closed, unmerged PR is abandoned work and does not count.
					prs: [pr(2, { additions: 100, deletions: 30 }), pr(3, { additions: 20, deletions: 0 }), pr(4, { additions: 999, deletions: 999 }, "closed")],
				}),
			])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");

		await userEvent.click(screen.getByRole("button", { name: "Gantt" }));
		const gantt = await screen.findByTestId("session-gantt");
		expect(screen.getByTestId("board-topbar-label")).toHaveTextContent("Gantt");
		expect(within(gantt).getByText("+120")).toBeInTheDocument();
		expect(within(gantt).getByText("−30")).toBeInTheDocument();
		const row = (id: string) => gantt.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!;
		const cardWidth = (id: string) => parseFloat((row(id).firstElementChild as HTMLElement).style.getPropertyValue("--gantt-card-width"));
		// The child sits a level in under the blocker that started first, names the
		// other, and its 150 changed lines make it the widest card.
		const order = [...gantt.querySelectorAll<HTMLElement>("li[data-session-id]")].map((one) => one.dataset.sessionId);
		expect(order).toEqual(["s-parent", "s-child", "s-other"]);
		expect(row("s-child").style.getPropertyValue("--gantt-indent")).toBe("24px");
		expect(row("s-other").style.getPropertyValue("--gantt-indent")).toBe("0px");
		expect(within(row("s-child")).getByTestId("gantt-also-waits-on")).toHaveTextContent("Also waits on other blocker");
		expect(within(row("s-other")).queryByTestId("gantt-also-waits-on")).not.toBeInTheDocument();
		expect(cardWidth("s-child")).toBeGreaterThan(cardWidth("s-parent"));
		// Sizes come from the cached PR facts: nothing is diffed per card.
		expect(getMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/workspace/manifest", expect.anything());
		act(() => useViewPreferencesStore.getState().setBoardView("lanes"));
	});

	it("searches the graph and Gantt like the lanes, keeping what each match waits on dimmed above it", async () => {
		const base = { number: 1, url: "https://github.com/acme/repo/pull/1" };
		workspaceQueryMock.mockReturnValue({
			data: [workspaceWithSessions([
				boardSession({
					id: "p1-orc", title: "the base change", status: "working", kind: "worker", createdAt: "2026-01-01T00:00:00Z",
					prs: [{ ...base, state: "open", ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-01-01T00:00:00Z" }],
				}),
				boardSession({ id: "s-login", title: "fix login redirect", status: "working", kind: "worker", blockedBy: [base], createdAt: "2026-01-01T00:01:00Z" }),
				boardSession({ id: "s-theme", title: "theme picker", status: "working", kind: "worker", blockedBy: [base], createdAt: "2026-01-01T00:02:00Z" }),
				boardSession({ id: "s-solo", title: "unrelated task", status: "working", kind: "worker", createdAt: "2026-01-01T00:03:00Z" }),
			])],
			isError: false,
			isSuccess: true,
		});
		renderBoard("p1");
		const field = () => screen.getByRole("searchbox", { name: "Search through board" });
		const cards = (root: HTMLElement) => within(root).getAllByTestId("board-session-card").map((card) => card.textContent ?? "");
		const contextOf = (root: HTMLElement, title: string) =>
			within(root).getByText(title).closest<HTMLElement>("[data-search-context]");

		await userEvent.click(screen.getByRole("button", { name: "Graph" }));
		await userEvent.type(field(), "login");
		const graph = await screen.findByTestId("session-graph");
		await waitFor(() => expect(cards(graph)).toHaveLength(2));
		expect(cards(graph).some((text) => text.includes("theme picker") || text.includes("unrelated task"))).toBe(false);
		// The PR the match waits on stays above it, dimmed; the match is not.
		expect(contextOf(graph, "the base change")).toHaveClass("opacity-60");
		expect(graph.querySelector('[data-blocker-link="p1-orc s-login"]')).not.toBeNull();
		expect(contextOf(graph, "fix login redirect")).toBeNull();
		// Matches that happen not to be linked are not "no links yet".
		expect(within(graph).queryByRole("status")).not.toBeInTheDocument();

		// The query carries over to the Gantt.
		await userEvent.click(screen.getByRole("button", { name: "Gantt" }));
		const gantt = await screen.findByTestId("session-gantt");
		expect(gantt.querySelector('[data-session-id="s-login"]')).not.toBeNull();
		expect(gantt.querySelector('[data-session-id="p1-orc"] [data-search-context]')).not.toBeNull();
		expect(gantt.querySelector('[data-session-id="s-theme"]')).toBeNull();

		// A query nothing matches shows the board's empty state, in any view.
		await userEvent.clear(field());
		await userEvent.type(field(), "nothing-like-this");
		expect(await screen.findByTestId("board-search-empty")).toHaveTextContent("No sessions match “nothing-like-this”");
		expect(screen.queryByTestId("session-gantt")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
		expect(await screen.findByTestId("session-gantt")).toBeInTheDocument();
		expect(within(screen.getByTestId("session-gantt")).getAllByTestId("board-session-card")).toHaveLength(4);
		act(() => useViewPreferencesStore.getState().setBoardView("lanes"));
	});
});

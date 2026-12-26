import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudWorkspaceReviewSummaryQueryOptions, REVIEW_SUMMARY_MAX_FAILED_POLLS, REVIEW_SUMMARY_POLL_MS, reviewSummaryPollingStopped } from "../hooks/useCloudWorkspaceReview";
import { CloudCpError, type CloudCpClient, type CloudCpWorkspaceReviewResponse } from "../lib/cloud-cp";
import { resetCloudWorkerStartingForTests } from "../lib/cloud-worker-starting";
import { sessionCanvasQueryKey, type SessionCanvas } from "../hooks/useSessionCanvas";
import { settingsQueryKey } from "../hooks/useSettings";
import { sessionWorkspaceFilesQueryKey, type WorkspaceFilesResponse } from "../hooks/useSessionWorkspaceFiles";
import { markCloudTried, resetCloudTried, useCloudTriedStore } from "../lib/cloud-tried";
import { resetPRTabs, usePRTabs } from "../lib/pr-tabs";
import { sessionScmSummaryQueryKey, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import { useUiStore } from "../stores/ui-store";
import { resetPRMergeMethods } from "./PRActions";
import type { WorkspaceSession } from "../types/workspace";
import {
	QUICK_DETAILS_INNER_PADDING_PX,
	QUICK_DETAILS_INSET_PX,
	QUICK_DETAILS_RESERVE_PX,
	SessionQuickDetailsFloatingPanel,
	SessionQuickDetailsPanel,
	quickChecksRingArcs,
	SessionQuickDetailsTrigger,
} from "./SessionQuickDetails";
import { TooltipProvider } from "./ui/tooltip";

vi.mock("motion/react", () => ({ useReducedMotion: () => false }));

vi.mock("./ArtifactThumbnail", () => ({
	ArtifactThumbnail: ({ row }: { row: { name: string; hostId?: string } }) => (
		<span data-host-id={row.hostId} data-testid="mock-artifact-thumb">
			{row.name}
		</span>
	),
}));

vi.mock("./ArtifactSnapshotThumbnail", () => ({
	ArtifactSnapshotThumbnail: ({ row, size }: { row: { name: string }; size?: string }) => (
		<span data-size={size} data-testid="mock-artifact-snapshot">
			{row.name}
		</span>
	),
}));

const openExternalMock = vi.fn().mockResolvedValue(undefined);
const writeTextMock = vi.fn().mockResolvedValue(undefined);

vi.mock("../lib/bridge", () => ({
	aoBridge: {
		app: {
			openExternal: (...args: unknown[]) => openExternalMock(...args),
		},
		clipboard: {
			writeText: (...args: unknown[]) => writeTextMock(...args),
		},
		editorHandoff: {
			getState: vi.fn().mockResolvedValue({ workspaceAvailable: true, targets: [] }),
			open: vi.fn().mockResolvedValue(undefined),
			copyWorkspacePath: vi.fn().mockResolvedValue(undefined),
		},
	},
}));

const postMock = vi.fn();
const getMock = vi.fn();

vi.mock("../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/host-clients")>()),
	clientForSessionHost: () => ({ GET: (...args: unknown[]) => getMock(...args), POST: (...args: unknown[]) => postMock(...args) }),
}));

// Not signed in to Cloud unless a test hands the panel a client.
const cloudCp = vi.hoisted(() => ({ value: { client: {} as unknown, ready: false, baseUrl: "" } }));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => cloudCp.value,
}));

// Which sessions' change totals each view keeps current from the session's events; it still listens.
const summaryListeners = vi.hoisted(() => [] as Array<{ orgId: string | undefined; sessionId: string; enabled: boolean }>);
vi.mock("../hooks/useCloudWorkspaceReview", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useCloudWorkspaceReview")>();
	return {
		...actual,
		useCloudWorkspaceSummaryEvents: (args: Parameters<typeof actual.useCloudWorkspaceSummaryEvents>[0]) => {
			summaryListeners.push({ orgId: args.orgId, sessionId: args.sessionId, enabled: args.enabled });
			actual.useCloudWorkspaceSummaryEvents(args);
		},
	};
});

// The move menu's availability hooks reach Cloud; each test says what they offer.
const moves = vi.hoisted(() => ({
	toCloud: { available: false, signingIn: false, busy: false, start: vi.fn() },
	toHere: { available: false, busy: false, start: vi.fn() },
}));
vi.mock("./cloud-suggestions/ContinueInCloudButton", () => ({ useContinueInCloud: () => moves.toCloud }));
vi.mock("./cloud-suggestions/ContinueHereButton", () => ({ useContinueHere: () => moves.toHere }));
// Computer moves: each test lists the computers with a project for the session's repository.
const computerMoves = vi.hoisted(() => ({ targets: [] as { hostId: string; projectId: string; label: string; projectName: string; orchestrator: boolean }[], choose: vi.fn() }));
vi.mock("../hooks/useMoveSession", () => ({
	useMoveTargets: (session: unknown) => ({ targets: session ? computerMoves.targets : [] }),
	useMoveSession: (session: unknown) => (session ? { choose: computerMoves.choose } : undefined),
}));

function makeSession(overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return {
		id: "sess-1",
		workspaceId: "proj-1",
		workspaceName: "agent-orchestrator",
		title: "Quick details panel",
		provider: "claude-code",
		kind: "worker",
		mode: "chat",
		branch: "ao/session-panel/quick-details",
		status: "working",
		displayStatus: "Working",
		activity: { state: "active", lastActivityAt: "2026-11-23T08:00:00Z" },
		updatedAt: "2026-11-23T08:00:00Z",
		prs: [
			{
				url: "https://github.com/org/repo/pull/42",
				number: 42,
				state: "open",
				ci: "passing",
				review: "approved",
				mergeability: "mergeable",
				reviewComments: false,
				updatedAt: "2026-11-23T08:00:00Z",
			},
		],
		artifactFiles: [
			{
				id: "art-1",
				kind: "markdown",
				name: "summary.md",
				path: "summary.md",
				size: 120,
				updatedAt: "2026-11-23T08:00:00Z",
				registered: true,
			},
		],
		...overrides,
	};
}

function makeQueryClient() {
	return new QueryClient({
		defaultOptions: {
			queries: { retry: false, staleTime: Infinity },
		},
	});
}

function renderWithProviders(ui: ReactNode, queryClient = makeQueryClient()) {
	return {
		queryClient,
		...render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>{ui}</TooltipProvider>
			</QueryClientProvider>,
		),
	};
}

/** A ready, open GitHub PR as the session's PR summary lists it. */
function menuSummary(overrides: Partial<SessionPRSummary> = {}): SessionPRSummary {
	return {
		url: "https://github.com/org/repo/pull/42",
		htmlUrl: "https://github.com/org/repo/pull/42",
		number: 42,
		state: "open",
		title: "feat(sidebar): add PR menus",
		provider: "github",
		repo: "org/repo",
		sourceBranch: "ao/sess-1/pr-menus",
		targetBranch: "main",
		headSha: "a".repeat(40),
		updatedAt: "2026-12-10T09:00:00Z",
		ci: { state: "passing", autoInjectCI: false, failingChecks: [], checks: [] },
		mergeability: { state: "mergeable" },
		review: { decision: "approved", hasUnresolvedHumanComments: false, reviews: [] },
		...overrides,
	} as unknown as SessionPRSummary;
}

/** Seeds GitHub's answer to whether this account may merge PR #42 past its branch's rules. */
function seedMergeAccess(queryClient: QueryClient, canMergeAsAdmin: boolean, checks = "failing") {
	queryClient.setQueryData(["pr-merge-access", "", "https://github.com/org/repo/pull/42", "a".repeat(40), "approved", checks], { canMergeAsAdmin });
}

/** A menu's rows as [label, letter] pairs. */
function menuRows(menu: HTMLElement) {
	return within(menu).getAllByRole("menuitem").map((item) => [item.querySelector(".truncate")?.textContent, item.getAttribute("aria-keyshortcuts")]);
}

beforeEach(() => {
	openExternalMock.mockClear();
	moves.toCloud = { available: false, signingIn: false, busy: false, start: vi.fn() };
	moves.toHere = { available: false, busy: false, start: vi.fn() };
	computerMoves.targets = [];
	computerMoves.choose = vi.fn();
	writeTextMock.mockClear();
	postMock.mockReset();
	getMock.mockReset();
	getMock.mockImplementation((path: string) => path === "/api/v1/prs/{id}/merge-access"
		? Promise.resolve({ data: { canMergeAsAdmin: false }, error: undefined })
		: Promise.reject(new Error(`unexpected GET ${path}`)));
	resetPRMergeMethods();
	postMock.mockResolvedValue({ data: { ok: true, prNumber: 42, method: "squash", state: "merged", stateChangedAt: "2026-12-10T10:00:00Z" }, error: undefined });
	window.localStorage.removeItem("ao.quickDetails.open");
	resetCloudTried();
	useUiStore.setState({ developerMode: false, inspectorSessions: {}, isQuickDetailsOpen: true, moveSessionTarget: null });
	resetPRTabs();
});

describe("SessionQuickDetailsPanel", () => {
	describe("where it runs", () => {
		it("says a local session runs on this computer and opens the move from the menu, never a sign-in", () => {
			moves.toCloud.available = true;
			const session = makeSession();
			renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={session} subagentsAvailable />);
			const row = screen.getByTestId("quick-details-move-row");
			expect(within(row).getByText("This computer")).toBeInTheDocument();

			fireEvent.pointerDown(row, { button: 0, ctrlKey: false });
			expect(screen.getByTestId("quick-details-move-local")).toHaveAttribute("aria-checked", "true");
			expect(screen.getByTestId("quick-details-move-cloud")).toHaveAttribute("aria-checked", "false");
			// The current place is not a move.
			fireEvent.click(screen.getByTestId("quick-details-move-local"));
			expect(useUiStore.getState().moveSessionTarget).toBeNull();

			fireEvent.pointerDown(row, { button: 0, ctrlKey: false });
			fireEvent.click(screen.getByTestId("quick-details-move-cloud"));
			// The dialog handles a signed-out user; the menu never starts the browser sign-in.
			expect(useUiStore.getState().moveSessionTarget?.id).toBe(session.id);
			expect(moves.toCloud.start).not.toHaveBeenCalled();
		});

		it("says a Cloud session runs in Cloud and opens the move to this computer from the menu", () => {
			moves.toHere.available = true;
			const session = makeSession({ cloud: { orgId: "org-1" } });
			renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={session} subagentsAvailable />);
			const row = screen.getByTestId("quick-details-move-row");
			expect(within(row).getByText("Cloud")).toBeInTheDocument();

			fireEvent.pointerDown(row, { button: 0, ctrlKey: false });
			expect(screen.getByTestId("quick-details-move-cloud")).toHaveAttribute("aria-checked", "true");
			fireEvent.click(screen.getByTestId("quick-details-move-local"));
			expect(useUiStore.getState().moveSessionTarget?.id).toBe(session.id);
		});

		it("invites a first Cloud try with a notification badge until the menu is opened on that project", () => {
			moves.toCloud.available = true;
			renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable />);
			const row = screen.getByTestId("quick-details-move-row");
			expect(row.querySelector("[data-cloud-invite-badge]")).not.toBeNull();

			fireEvent.pointerDown(row, { button: 0, ctrlKey: false });
			expect(row.querySelector("[data-cloud-invite-badge]")).toBeNull();
			expect(useCloudTriedStore.getState().tried["proj-1"]).toBe(true);
			expect(JSON.parse(window.localStorage.getItem("ao.cloudTriedProjects") ?? "[]")).toEqual(["proj-1"]);
		});

		it("shows no invite badge on a Cloud session or once a move was opened on the project", () => {
			moves.toHere.available = true;
			const cloud = renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession({ cloud: { orgId: "org-1" } })} subagentsAvailable />);
			expect(screen.getByTestId("quick-details-move-row").querySelector("[data-cloud-invite-badge]")).toBeNull();
			cloud.unmount();

			moves.toCloud.available = true;
			// A move opened from any surface (here the session menu's path) counts as a try.
			useUiStore.getState().openMoveSession(makeSession({ id: "sess-2" }));
			useUiStore.setState({ moveSessionTarget: null });
			renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable />);
			expect(screen.getByTestId("quick-details-move-row").querySelector("[data-cloud-invite-badge]")).toBeNull();

			resetCloudTried();
			markCloudTried("proj-2");
			expect(useCloudTriedStore.getState().tried["proj-1"]).toBeUndefined();
		});

		it("shows no move menu when no move is offered or for an orchestrator", () => {
			const { unmount } = renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable />);
			expect(screen.queryByTestId("quick-details-move-row")).not.toBeInTheDocument();
			unmount();

			const remote = renderWithProviders(<SessionQuickDetailsPanel hostId="remote-host-1" onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable />);
			expect(screen.queryByTestId("quick-details-move-row")).not.toBeInTheDocument();
			remote.unmount();

			computerMoves.targets = [{ hostId: "ao-akl-10", projectId: "proj-9", label: "ao-akl-10", projectName: "agent-orchestrator", orchestrator: false }];
			// An orchestrator moves only with its whole project.
			const project = renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession({ kind: "orchestrator" })} subagentsAvailable />);
			expect(screen.queryByTestId("quick-details-move-row")).not.toBeInTheDocument();
			project.unmount();

			moves.toCloud.available = true;
			renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator session={makeSession({ kind: "orchestrator" })} subagentsAvailable />);
			expect(screen.queryByTestId("quick-details-move-row")).not.toBeInTheDocument();
		});

		it("lists the other computers with the project and moves the session there, from this computer or a remote one", () => {
			computerMoves.targets = [
				{ hostId: "ao-akl-10", projectId: "proj-9", label: "ao-akl-10", projectName: "agent-orchestrator", orchestrator: false },
				{ hostId: "ao-akl-10", projectId: "proj-10", label: "ao-akl-10", projectName: "agent-orchestrator copy", orchestrator: false },
			];
			const local = renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable />);
			const row = screen.getByTestId("quick-details-move-row");
			expect(within(row).getByText("This computer")).toBeInTheDocument();
			expect(row.querySelector("[data-cloud-invite-badge]")).toBeNull();
			fireEvent.pointerDown(row, { button: 0, ctrlKey: false });
			expect(screen.queryByTestId("quick-details-move-cloud")).not.toBeInTheDocument();
			expect(screen.getAllByTestId("quick-details-move-host-ao-akl-10")).toHaveLength(1);
			fireEvent.click(screen.getByTestId("quick-details-move-host-ao-akl-10"));
			expect(computerMoves.choose).toHaveBeenCalledWith(expect.objectContaining({ hostId: "ao-akl-10", projectId: "proj-9" }));
			expect(useUiStore.getState().moveSessionTarget).toBeNull();
			local.unmount();

			computerMoves.choose = vi.fn();
			computerMoves.targets = [{ hostId: "local", projectId: "proj-1", label: "This computer", projectName: "agent-orchestrator", orchestrator: false }];
			renderWithProviders(<SessionQuickDetailsPanel hostId="ao-akl-10" onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable />);
			const remoteRow = screen.getByTestId("quick-details-move-row");
			expect(within(remoteRow).getByText("ao-akl-10")).toBeInTheDocument();
			fireEvent.pointerDown(remoteRow, { button: 0, ctrlKey: false });
			expect(screen.getByTestId("quick-details-move-host-ao-akl-10")).toHaveAttribute("aria-checked", "true");
			fireEvent.click(screen.getByTestId("quick-details-move-local"));
			expect(computerMoves.choose).toHaveBeenCalledWith(expect.objectContaining({ hostId: "local", projectId: "proj-1" }));
		});
	});

	it("shows a Design row with the canvas's frame count that opens the Canvas tab, only while the canvas is on", () => {
		const session = makeSession();
		const queryClient = makeQueryClient();
		const frame = { title: "Home", x: 0, y: 0, width: 390, height: 844, revision: 1 };
		queryClient.setQueryData(sessionCanvasQueryKey(session.id), {
			revision: 2,
			frames: [{ ...frame, id: "home" }, { ...frame, id: "pricing", x: 470 }],
			comments: [],
		} as unknown as SessionCanvas);
		const onOpenInspectorView = vi.fn();
		const panel = <SessionQuickDetailsPanel onOpenInspectorView={onOpenInspectorView} orchestrator={false} session={session} subagentsAvailable />;

		// Off by default: no row even though the session has frames.
		const { unmount } = renderWithProviders(panel, queryClient);
		expect(screen.queryByTestId("quick-details-design-row")).not.toBeInTheDocument();
		unmount();

		useUiStore.setState({ developerMode: true });
		queryClient.setQueryData(settingsQueryKey, { canvas: true });
		renderWithProviders(panel, queryClient);
		const row = screen.getByTestId("quick-details-design-row");
		expect(within(row).getByText("Design")).toBeInTheDocument();
		expect(within(row).getByText("2 frames")).toBeInTheDocument();
		fireEvent.click(row);
		expect(onOpenInspectorView).toHaveBeenCalledWith("canvas");
	});

	it("counts only uncommitted work once every PR of the session is merged or closed", () => {
		const mergedPR = (number: number, state: "merged" | "closed") => ({
			url: `https://github.com/org/repo/pull/${number}`,
			number,
			state,
			ci: "passing",
			review: "approved",
			mergeability: "mergeable",
			reviewComments: false,
			updatedAt: "2026-11-23T08:00:00Z",
		});
		const branchFiles = [
			{ path: "src/a.ts", status: "modified" as const, additions: 1500, deletions: 1400, size: 1000, binary: false },
			{ path: "src/b.ts", status: "added" as const, additions: 88, deletions: 150, size: 500, binary: false },
		];
		const filesData = (uncommitted: WorkspaceFilesResponse["files"]): WorkspaceFilesResponse => ({
			sessionId: "s",
			commits: [],
			summary: { files: 2, additions: 1588, deletions: 1550 },
			truncated: false,
			files: branchFiles,
			sections: { committed: branchFiles, staged: [], unstaged: [], untracked: [], uncommitted },
			compareBaseRef: "origin/main",
		});
		// The session's own list is the whole branch as well.
		const session = makeSession({
			prs: [mergedPR(41, "merged"), mergedPR(42, "closed")],
			changedFiles: [{ path: "src/a.ts", additions: 1500, deletions: 1400 }],
		} as Partial<WorkspaceSession>);

		const clean = makeQueryClient();
		clean.setQueryData(sessionWorkspaceFilesQueryKey(session.id), filesData([]));
		const { unmount } = renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={session} subagentsAvailable={false} />,
			clean,
		);
		// What merged is not shown as pending work.
		expect(screen.queryByTestId("quick-details-diff-stats")).not.toBeInTheDocument();
		expect(within(screen.getByTestId("quick-details-changes-row")).getByText("No changes")).toBeInTheDocument();
		unmount();

		const dirty = makeQueryClient();
		dirty.setQueryData(sessionWorkspaceFilesQueryKey(session.id), filesData([
			{ path: "src/c.ts", status: "modified", additions: 4, deletions: 1, size: 100, binary: false },
		]));
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={session} subagentsAvailable={false} />,
			dirty,
		);
		const diffStats = screen.getByTestId("quick-details-diff-stats");
		expect(screen.getByTestId("quick-details-changes-row")).toHaveAccessibleName(/^Changes\s*1 file\s*4 lines added, 1 line deleted$/);
		expect(within(diffStats).getByText("+4")).toBeInTheDocument();
		expect(within(diffStats).getByText("-1")).toBeInTheDocument();
	});

	it("does not add up a file's staged and unstaged lines when an older daemon lists it in both groups", () => {
		const session = makeSession({
			prs: [{
				url: "https://github.com/org/repo/pull/42",
				number: 42,
				state: "merged",
				ci: "passing",
				review: "approved",
				mergeability: "mergeable",
				reviewComments: false,
				updatedAt: "2026-11-23T08:00:00Z",
			}],
		});
		const file = (path: string, additions: number, deletions: number) => ({ path, status: "modified" as const, additions, deletions, size: 100, binary: false });
		const queryClient = makeQueryClient();
		const filesData: WorkspaceFilesResponse = {
			sessionId: session.id,
			commits: [],
			summary: { files: 0, additions: 0, deletions: 0 },
			truncated: false,
			files: [],
			// No `uncommitted` group: an older daemon.
			sections: {
				committed: [],
				staged: [file("src/both.ts", 1, 1), file("src/staged.ts", 3, 0)],
				unstaged: [file("src/both.ts", 1, 1)],
				untracked: [file("src/new.ts", 5, 0)],
			},
		};
		queryClient.setQueryData(sessionWorkspaceFilesQueryKey(session.id), filesData);
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={session} subagentsAvailable={false} />,
			queryClient,
		);

		// Three files; the one in both groups adds no lines, the other two do.
		expect(within(screen.getByTestId("quick-details-changes-row")).getByText("3 files")).toBeInTheDocument();
		const diffStats = screen.getByTestId("quick-details-diff-stats");
		expect(within(diffStats).getByText("+8")).toBeInTheDocument();
		expect(diffStats).not.toHaveTextContent("-");
	});

	it("does not say No changes when a merged session's Git state could not be read", () => {
		const session = makeSession({
			prs: [{
				url: "https://github.com/org/repo/pull/42",
				number: 42,
				state: "merged",
				ci: "passing",
				review: "approved",
				mergeability: "mergeable",
				reviewComments: false,
				updatedAt: "2026-11-23T08:00:00Z",
			}],
		});
		const queryClient = makeQueryClient();
		const filesData: WorkspaceFilesResponse = {
			sessionId: session.id,
			commits: [],
			summary: { files: 0, additions: 0, deletions: 0 },
			truncated: false,
			files: [],
			// A degraded reading comes back with every group empty.
			sections: { committed: [], staged: [], unstaged: [], untracked: [], uncommitted: [] },
			degraded: true,
		};
		queryClient.setQueryData(sessionWorkspaceFilesQueryKey(session.id), filesData);
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={session} subagentsAvailable={false} />,
			queryClient,
		);

		const row = screen.getByTestId("quick-details-changes-row");
		expect(within(row).queryByText("No changes")).not.toBeInTheDocument();
		expect(within(row).getByText("—")).toBeInTheDocument();
	});

	it("shows project, diff stats, PR, artifact previews, and quick links without Browser or an agent/model row", () => {
		const session = makeSession();
		const queryClient = makeQueryClient();
		const filesData: WorkspaceFilesResponse = {
			sessionId: session.id,
			commits: [],
			summary: { files: 2, additions: 7026, deletions: 767 },
			truncated: false,
			files: [
				{ path: "src/a.ts", status: "modified", additions: 7000, deletions: 700, size: 1000, binary: false },
				{ path: "src/b.ts", status: "added", additions: 26, deletions: 67, size: 500, binary: false },
			],
			sections: { committed: [], staged: [], unstaged: [], untracked: [] },
			compareBaseRef: "origin/main",
		};
		queryClient.setQueryData(sessionWorkspaceFilesQueryKey(session.id), filesData);
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={session}
				subagentsAvailable
			/>,
			queryClient,
		);

		expect(screen.getByText("agent-orchestrator")).toBeInTheDocument();
		const diffStats = screen.getByTestId("quick-details-diff-stats");
		expect(within(diffStats).getByText("+7,026")).toBeInTheDocument();
		expect(within(diffStats).getByText("-767")).toBeInTheDocument();

		// The agent and model are on the chat's composer already; the card doesn't repeat them.
		expect(screen.queryByTestId("quick-details-status-row")).not.toBeInTheDocument();
		expect(screen.queryByTestId("quick-details-agent-row")).not.toBeInTheDocument();
		expect(screen.getByText("#42")).toBeInTheDocument();

		// Artifact preview tile is rendered and Browser link is absent.
		expect(screen.getByTestId("quick-details-link-artifacts")).toBeInTheDocument();
		expect(screen.getByTestId("quick-details-artifact-preview")).toBeInTheDocument();
		expect(screen.queryByTestId("quick-details-link-browser")).not.toBeInTheDocument();
		expect(screen.getByTestId("quick-details-link-reviews")).toBeInTheDocument();
		expect(screen.getByTestId("quick-details-link-subagents")).toBeInTheDocument();
		expect(screen.getByTestId("quick-details-link-summary")).toBeInTheDocument();
	});

	it("caps PRs and artifact previews like the board's cards, expanding each in place", () => {
		const onOpenInspectorView = vi.fn();
		const session = makeSession({
			prs: Array.from({ length: 5 }, (_, index) => ({
				url: `https://github.com/org/repo/pull/${100 + index}`,
				number: 100 + index,
				state: "merged" as const,
				ci: "passing" as const,
				review: "approved" as const,
				mergeability: "mergeable" as const,
				reviewComments: false,
				updatedAt: `2026-11-23T08:0${index}:00Z`,
			})),
			artifactFiles: Array.from({ length: 12 }, (_, index) => ({
				id: `art-${index}`,
				kind: "markdown" as const,
				name: `note-${index}.md`,
				path: `note-${index}.md`,
				size: 120,
				updatedAt: "2026-11-23T08:00:00Z",
				registered: true,
			})),
		});
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={onOpenInspectorView}
				orchestrator={false}
				session={session}
				subagentsAvailable={false}
			/>,
		);

		// Settled PRs show three at a time, as on a card.
		expect(screen.getAllByTestId("quick-details-pr-row")).toHaveLength(3);
		const prToggle = screen.getByTestId("quick-details-pr-overflow-toggle");
		expect(prToggle).toHaveTextContent("+2 more");
		fireEvent.click(prToggle);
		expect(screen.getAllByTestId("quick-details-pr-row")).toHaveLength(5);
		expect(prToggle).toHaveTextContent("Show less");
		fireEvent.click(prToggle);
		expect(screen.getAllByTestId("quick-details-pr-row")).toHaveLength(3);

		// Two artifact previews, ten when expanded, then the inspector for the rest.
		expect(screen.getAllByTestId("quick-details-artifact-preview")).toHaveLength(2);
		const artifactToggle = screen.getByTestId("quick-details-artifact-overflow-toggle");
		expect(artifactToggle).toHaveTextContent("+10 more");
		expect(screen.queryByRole("button", { name: "Open in inspector" })).not.toBeInTheDocument();
		fireEvent.click(artifactToggle);
		expect(screen.getAllByTestId("quick-details-artifact-preview")).toHaveLength(10);
		fireEvent.click(screen.getByRole("button", { name: "Open in inspector" }));
		expect(onOpenInspectorView).toHaveBeenCalledWith("artifacts");
	});

	it("heads a bot's card with its face and name and lists its sessions under a row that opens Summary", () => {
		const onOpenInspectorView = vi.fn();
		const onOpenSession = vi.fn();
		renderWithProviders(
			<SessionQuickDetailsPanel
				botSessions={[makeSession({ id: "w1", title: "Review the page" }), makeSession({ id: "w2", title: "Scaffold the page" })]}
				heading={{ icon: <span data-testid="bot-face" />, label: "Juno" }}
				onOpenInspectorView={onOpenInspectorView}
				onOpenSession={onOpenSession}
				orchestrator
				session={makeSession({ kind: "orchestrator", prs: [], artifactFiles: [] })}
				subagentsAvailable={false}
			/>,
		);

		expect(screen.getByTestId("bot-face")).toBeInTheDocument();
		expect(screen.getByText("Juno")).toBeInTheDocument();
		expect(screen.queryByText("agent-orchestrator")).not.toBeInTheDocument();
		// No "..." menu: its items act on the bot's home session.
		expect(screen.queryByTestId("quick-details-actions-trigger")).not.toBeInTheDocument();
		// The Sessions row opens Summary, so the card has no View all.
		expect(screen.queryByTestId("quick-details-link-summary")).not.toBeInTheDocument();
		const row = screen.getByTestId("quick-details-link-sessions");
		expect(row).toHaveTextContent("Workers");
		expect(row).not.toHaveTextContent("2");
		fireEvent.click(row);
		expect(onOpenInspectorView).toHaveBeenLastCalledWith("summary");
		const sessions = screen.getAllByTestId("quick-details-bot-session");
		expect(sessions.map((entry) => entry.textContent)).toEqual(["Review the page", "Scaffold the page"]);
		fireEvent.click(sessions[1]!);
		expect(onOpenSession).toHaveBeenLastCalledWith("w2");
	});

	it("holds no room for a connectors row the chat has not filled on a bot's card", () => {
		let slot: HTMLDivElement | null = null;
		renderWithProviders(
			<SessionQuickDetailsPanel
				botSessions={[{ id: "w1", title: "Fix login", provider: "claude-code" } as never]}
				connectorsRef={(node) => { slot = node; }}
				heading={{ icon: <span />, label: "Juno" }}
				onOpenInspectorView={vi.fn()}
				orchestrator
				session={makeSession({ kind: "orchestrator", prs: [] })}
				subagentsAvailable={false}
			/>,
		);
		expect(slot).not.toBeNull();
		expect(slot!.className).not.toContain("h-7");
	});

	it("folds a bot's extra artifacts under the same Show more row as its sessions", () => {
		renderWithProviders(
			<SessionQuickDetailsPanel
				botSessions={[]}
				heading={{ icon: <span />, label: "Juno" }}
				onOpenInspectorView={vi.fn()}
				orchestrator
				session={makeSession({
					kind: "orchestrator",
					prs: [],
					artifactFiles: Array.from({ length: 4 }, (_, index) => ({
						id: `art-${index}`,
						kind: "markdown" as const,
						name: `note-${index}.md`,
						path: `note-${index}.md`,
						size: 120,
						updatedAt: "2026-11-23T08:00:00Z",
						registered: true,
					})),
				})}
				subagentsAvailable={false}
			/>,
		);

		expect(screen.getAllByTestId("quick-details-artifact-preview")).toHaveLength(2);
		const toggle = screen.getByTestId("quick-details-artifact-overflow-toggle");
		expect(toggle).toHaveTextContent("Show more");
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		fireEvent.click(toggle);
		expect(screen.getAllByTestId("quick-details-artifact-preview")).toHaveLength(4);
		expect(toggle).toHaveTextContent("Show less");
	});

	it("shows a paused routine as Paused, with no switch", () => {
		renderWithProviders(
			<SessionQuickDetailsPanel
				botRoutines={[
					{ id: "r1", name: "Morning check", scheduleText: "Every day at 9:00 am" },
					{ id: "r2", name: "Weekly sweep", scheduleText: "Every Monday", paused: true },
				]}
				heading={{ icon: <span />, label: "Juno" }}
				onOpenInspectorView={vi.fn()}
				orchestrator
				session={makeSession({ kind: "orchestrator", prs: [], artifactFiles: [] })}
				subagentsAvailable={false}
			/>,
		);

		expect(screen.getAllByTestId("quick-details-bot-routine")[1]).toHaveTextContent("Paused");
		expect(screen.queryByRole("switch")).toBeNull();
	});

	it("lists three of a bot's sessions and three of its routines until Show more is pressed", () => {
		renderWithProviders(
			<SessionQuickDetailsPanel
				botSessions={Array.from({ length: 7 }, (_, index) => makeSession({ id: `w${index}`, title: `Session ${index}` }))}
				botRoutines={Array.from({ length: 5 }, (_, index) => ({ id: `r${index}`, name: `Routine ${index}`, scheduleText: "Every day at 9:00 am" }))}
				heading={{ icon: <span />, label: "Juno" }}
				onOpenInspectorView={vi.fn()}
				orchestrator
				session={makeSession({ kind: "orchestrator", prs: [], artifactFiles: [] })}
				subagentsAvailable={false}
			/>,
		);

		expect(screen.getAllByTestId("quick-details-bot-session")).toHaveLength(3);
		fireEvent.click(screen.getByTestId("quick-details-session-overflow-toggle"));
		expect(screen.getAllByTestId("quick-details-bot-session")).toHaveLength(7);

		expect(screen.getAllByTestId("quick-details-bot-routine")).toHaveLength(3);
		fireEvent.click(screen.getByTestId("quick-details-routine-overflow-toggle"));
		expect(screen.getAllByTestId("quick-details-bot-routine")).toHaveLength(5);
	});

	it("leaves the sessions out while a bot has started none", () => {
		renderWithProviders(
			<SessionQuickDetailsPanel
				botSessions={[]}
				heading={{ icon: <span />, label: "Juno" }}
				onOpenInspectorView={vi.fn()}
				orchestrator
				session={makeSession({ kind: "orchestrator", prs: [], artifactFiles: [] })}
				subagentsAvailable
			/>,
		);

		expect(screen.queryByTestId("quick-details-link-sessions")).not.toBeInTheDocument();
		expect(screen.queryByTestId("quick-details-link-summary")).not.toBeInTheDocument();
		expect(screen.getByTestId("quick-details-link-subagents")).toBeInTheDocument();
	});

	it("jumps to the target inspector tab or opens clicked artifact preview without dismissing quick details state", () => {
		const session = makeSession();
		const onOpenInspectorView = vi.fn();
		const onOpenArtifact = vi.fn();
		const onClose = vi.fn();
		renderWithProviders(
			<SessionQuickDetailsPanel
				onClose={onClose}
				onOpenArtifact={onOpenArtifact}
				onOpenInspectorView={onOpenInspectorView}
				orchestrator={false}
				session={session}
				subagentsAvailable
			/>,
		);

		fireEvent.click(screen.getByTestId("quick-details-changes-row"));
		expect(onClose).not.toHaveBeenCalled();
		expect(onOpenInspectorView).toHaveBeenLastCalledWith("files");

		fireEvent.click(screen.getByTestId("quick-details-artifact-preview"));
		expect(onOpenArtifact).toHaveBeenCalledWith({ path: "summary.md" });

		fireEvent.click(screen.getByTestId("quick-details-link-artifacts"));
		expect(onOpenInspectorView).toHaveBeenLastCalledWith("artifacts");

		fireEvent.click(screen.getByTestId("quick-details-link-reviews"));
		expect(onOpenInspectorView).toHaveBeenLastCalledWith("reviews");

		fireEvent.click(screen.getByTestId("quick-details-link-subagents"));
		expect(onOpenInspectorView).toHaveBeenLastCalledWith("subagents");

		fireEvent.click(screen.getByTestId("quick-details-link-summary"));
		expect(onOpenInspectorView).toHaveBeenLastCalledWith("summary");
	});

	it("lists all PRs with status and opens each in the right sidebar's PR tab", () => {
		useUiStore.setState({ developerMode: true });
		const session = makeSession({
			prs: [
				{
					url: "https://github.com/org/repo/pull/142",
					number: 142,
					state: "open",
					ci: "passing",
					review: "approved",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-11-23T08:20:00Z",
				},
				{
					url: "https://github.com/org/repo/pull/141",
					number: 141,
					state: "open",
					ci: "failing",
					review: "none",
					mergeability: "unstable",
					reviewComments: false,
					updatedAt: "2026-11-23T08:15:00Z",
				},
				{
					url: "https://github.com/org/repo/pull/138",
					number: 138,
					state: "merged",
					ci: "passing",
					review: "approved",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-11-23T08:00:00Z",
				},
			],
		});
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={session}
				subagentsAvailable={false}
			/>,
		);

		const rows = screen.getAllByTestId("quick-details-pr-row");
		expect(rows).toHaveLength(3);
		// sortedPRs orders urgent open PRs first (checks failing -> ready to merge -> merged).
		expect(rows[0]).toHaveTextContent("#141");
		expect(rows[0]).toHaveTextContent("Checks failing");
		expect(rows[1]).toHaveTextContent("#142");
		expect(rows[1]).toHaveTextContent("Ready to merge");
		expect(rows[2]).toHaveTextContent("#138");
		expect(rows[2]).toHaveTextContent("Merged");

		const tabs = renderHook(() => usePRTabs("sess-1"));
		for (const [index, number] of [[0, 141], [1, 142], [2, 138]] as const) {
			fireEvent.click(rows[index]);
			expect(tabs.result.current.sidebar?.url).toBe(`https://github.com/org/repo/pull/${number}`);
		}
		// Each PR opens in a sidebar tab of its own; the last one clicked is in front.
		const inspector = useUiStore.getState().inspectorSessions["sess-1"];
		expect(inspector).toMatchObject({ isOpen: true, view: "pr:https://github.com/org/repo/pull/138" });
		expect(inspector?.openTabs).toEqual(expect.arrayContaining([141, 142, 138].map((number) => `pr:https://github.com/org/repo/pull/${number}`)));
		expect(openExternalMock).not.toHaveBeenCalled();
	});

	it("says a just-opened PR's checks are starting instead of a bare Open", () => {
		const queryClient = makeQueryClient();
		const now = Date.now();
		const summary = (number: number, updatedAt: number) => ({
			url: `https://github.com/org/repo/pull/${number}`,
			number,
			state: "open",
			updatedAt: new Date(updatedAt).toISOString(),
			detailsObservedAt: new Date(now).toISOString(),
			ci: { state: "unknown", autoInjectCI: false, failingChecks: [], checks: [] },
			mergeability: { state: "unknown" },
			review: { decision: "none", hasUnresolvedHumanComments: false, reviews: [] },
		});
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), {
			// #151 was opened seconds ago; #152 has sat long enough that nothing checks it.
			prs: [summary(151, now - 5_000), summary(152, now - 60 * 60_000)] as unknown as SessionPRSummary[],
			linkedPrs: [],
		});
		const fact = (number: number) => ({
			url: `https://github.com/org/repo/pull/${number}`,
			number,
			state: "open" as const,
			ci: "unknown",
			review: "none",
			mergeability: "unknown",
			reviewComments: false,
			updatedAt: new Date(now).toISOString(),
		});
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={makeSession({ prs: [fact(151), fact(152), fact(153)] })}
				subagentsAvailable={false}
			/>,
			queryClient,
		);
		const rows = screen.getAllByTestId("quick-details-pr-row");
		const row = (number: number) => rows.find((candidate) => candidate.textContent?.includes(`#${number}`))!;
		const starting = row(151).querySelector('[data-quick-row-meta] [data-checks-state="starting"]');
		expect(starting).toHaveTextContent("Checks starting");
		// The empty ring a running count fills from.
		expect(starting?.querySelector("svg")).not.toBeNull();
		expect(row(151).querySelector("[data-quick-row-meta]")).not.toHaveTextContent("Open");
		// Nothing checks #152, and #153's details have not loaded: both stay a plain Open.
		for (const number of [152, 153]) {
			expect(row(number).querySelector('[data-checks-state="starting"]')).toBeNull();
			expect(row(number)).toHaveTextContent("Open");
		}
	});

	it("uses fresher summary facts and htmlUrl match instead of falling back to number and Open", () => {
		const queryClient = makeQueryClient();
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), {
			prs: [{
				url: "https://github.com/new-org/repo/pull/160",
				htmlUrl: "https://github.com/org/repo/pull/160",
				number: 160,
				title: "fix(pr): keep row status current",
				state: "open",
				ci: { state: "passing", autoInjectCI: false, failingChecks: [], checks: [{ name: "build", status: "passed" }] },
				mergeability: { state: "mergeable" },
				review: { decision: "approved", hasUnresolvedHumanComments: false, reviews: [] },
			}] as unknown as SessionPRSummary[],
			linkedPrs: [],
		});
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={makeSession({
					prs: [{
						url: "https://github.com/org/repo/pull/160",
						number: 160,
						state: "open",
						ci: "unknown",
						review: "none",
						mergeability: "unknown",
						reviewComments: false,
						updatedAt: "2026-11-23T08:15:00Z",
					}],
				})}
				subagentsAvailable={false}
			/>,
			queryClient,
		);
		const row = screen.getByTestId("quick-details-pr-row");
		expect(row).toHaveTextContent("Keep row status current");
		expect(row).toHaveTextContent("Ready to merge");
		expect(row).not.toHaveTextContent("Open");
	});

	it("says how far a PR's checks have got once the session's PR summary lists them", () => {
		const queryClient = makeQueryClient();
		const pr = (number: number, statuses: string[], title?: string) => ({
			url: `https://github.com/org/repo/pull/${number}`,
			number,
			title,
			ci: { state: "pending", autoInjectCI: false, failingChecks: [], checks: statuses.map((status, index) => ({ name: `check-${index}`, status })) },
		});
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), {
			prs: [pr(141, ["failed", "passed", "in_progress"], "fix(sidebar): fix sidebar shortcuts"), pr(142, ["passed", "passed", "queued", "skipped"])] as unknown as SessionPRSummary[],
			linkedPrs: [],
		});
		const fact = (number: number, ci: "failing" | "pending") => ({
			url: `https://github.com/org/repo/pull/${number}`,
			number,
			state: "open" as const,
			ci,
			review: "none",
			mergeability: "unknown",
			reviewComments: false,
			updatedAt: "2026-11-23T08:15:00Z",
		});
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={makeSession({ prs: [fact(141, "failing"), fact(142, "pending")] })}
				subagentsAvailable={false}
			/>,
			queryClient,
		);
		const rows = screen.getAllByTestId("quick-details-pr-row");
		const titled = rows.find((row) => row.textContent?.includes("#141"))!;
		// The title leads and the number follows it; the count is short, its wording read out.
		expect(titled).toHaveTextContent("Fix sidebar shortcuts");
		// A conventional-commit prefix comes off the row; the hover keeps the whole title.
		expect(titled).toHaveAttribute("title", "fix(sidebar): fix sidebar shortcuts #141");
		// The title keeps to one line, fading (and sliding on hover) instead of wrapping, and the checks sit on the line under it.
		expect(titled.querySelector("[data-quick-row-label] .session-title .session-title-track")).toHaveTextContent("Fix sidebar shortcuts");
		expect(titled.querySelector("[data-quick-row-label]")).not.toHaveClass("line-clamp-2");
		expect(titled.querySelector('[data-quick-row-meta] [data-checks-state="failed"]')).not.toBeNull();
		expect(within(titled).getByText("1 failing · 1 running, 1 failing · 1 running · 1 passed")).toHaveClass("sr-only");
		// A failing run that still has checks going says both in words, as GitHub does, never a finished-looking n/m.
		const failing = titled.querySelector('[data-checks-state="failed"]')!;
		expect(failing).toHaveTextContent("1 failing· 1 running");
		expect(failing).not.toHaveTextContent("1/3");
		expect(failing.querySelector("[data-checks-running]")).toHaveClass("text-muted-foreground");
		expect(failing).toHaveAttribute("title", "1 failing · 1 running\n1 failing · 1 running · 1 passed");
		// The words already say what the hover would, so a failing row holds still on hover.
		expect(failing.querySelector("[data-checks-breakdown]")).toBeNull();
		expect(failing.innerHTML).not.toContain("group-hover");
		const untitled = rows.find((row) => row.textContent?.includes("#142"))!;
		expect(untitled).toHaveTextContent("2/3 checks passed");
		expect(untitled.querySelector('[data-checks-state="running"]')).not.toBeNull();
		// While checks run, the hover trades the count for how many still run, shimmering; a finished run keeps its count.
		expect(untitled.querySelector("[data-checks-running]")).toHaveTextContent("1 running");
		expect(untitled.querySelector("[data-checks-running]")).toHaveClass("chat-working-shimmer", "hidden", "group-hover:inline");
		expect(within(untitled).getByText("2/3")).toHaveClass("group-hover:hidden");
		// A skipped check is part of the ring, in grey, though not of the count.
		expect([...untitled.querySelectorAll("[data-checks-arc]")].map((arc) => arc.getAttribute("data-checks-arc"))).toEqual(["passed", "running", "skipped"]);
	});

	it("cuts the checks ring into one arc per state, gaps between, sized by count", () => {
		const arcs = quickChecksRingArcs({ passed: 7, failed: 1, running: 4, skipped: 1 });
		expect(arcs.map((arc) => arc.state)).toEqual(["passed", "failed", "running", "skipped"]);
		const circumference = 2 * Math.PI * 4.5;
		const drawn = arcs.reduce((sum, arc) => sum + arc.length, 0);
		// Four gaps of 1.4 share the ring with the arcs.
		expect(drawn).toBeCloseTo(circumference - 4 * 1.4, 5);
		expect(arcs[1].start).toBeCloseTo(arcs[0].length + 1.4, 5);
		// Each arc is the minimum plus its share of the rest, by count.
		const spare = circumference - 4 * 1.4 - 4 * 0.9;
		expect(arcs[0].length).toBeCloseTo(0.9 + (spare * 7) / 13, 5);
		expect(arcs[2].length).toBeCloseTo(0.9 + (spare * 4) / 13, 5);
		// However lopsided, the last arc ends inside the ring and the small ones keep the minimum.
		const lopsided = quickChecksRingArcs({ passed: 100, failed: 1, running: 1, skipped: 1 });
		const last = lopsided[lopsided.length - 1];
		expect(last.start + last.length).toBeLessThanOrEqual(circumference + 1e-9);
		expect(Math.min(...lopsided.map((arc) => arc.length))).toBeGreaterThanOrEqual(0.9);
		// One state alone is a whole ring, with no gap.
		expect(quickChecksRingArcs({ passed: 3, failed: 0, running: 0, skipped: 0 })).toEqual([
			{ state: "passed", color: "var(--color-github-success)", start: 0, length: circumference },
		]);
		expect(quickChecksRingArcs({ passed: 0, failed: 0, running: 0, skipped: 0 })).toEqual([]);
	});

	it("shows the avatars of people who reviewed or commented on a PR, not those only asked to", () => {
		const queryClient = makeQueryClient();
		const review = (reviewerId: string, verdict: string, submittedAt: string, isBot = false) => ({ reviewerId, verdict, submittedAt, isBot });
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), {
			prs: [
				{
					url: "https://github.com/org/repo/pull/141",
					number: 141,
					author: "me",
					ci: { state: "passing", autoInjectCI: false, failingChecks: [], checks: [] },
					review: { reviews: [review("alice", "approved", "2026-11-23T08:00:00Z"), review("bob", "commented", "2026-11-23T09:00:00Z"), review("me", "commented", "2026-11-23T09:30:00Z"), review("rabbit[bot]", "commented", "2026-11-23T10:00:00Z", true)] },
					// carol hasn't answered; bob and the bot, asked again, already have.
					requestedReviewers: [{ login: "carol" }, { login: "bob" }, { login: "rabbit[bot]" }],
				},
				{ url: "https://github.com/org/repo/pull/142", number: 142, author: "me", ci: { state: "passing", autoInjectCI: false, failingChecks: [], checks: [] }, review: {} },
			] as unknown as SessionPRSummary[],
			linkedPrs: [],
		});
		const fact = (number: number) => ({
			url: `https://github.com/org/repo/pull/${number}`,
			number,
			state: "open" as const,
			ci: "passing",
			review: "none",
			mergeability: "unknown",
			reviewComments: false,
			updatedAt: "2026-11-23T08:15:00Z",
		});
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={makeSession({ prs: [fact(141), fact(142)] })}
				subagentsAvailable={false}
			/>,
			queryClient,
		);
		const rows = screen.getAllByTestId("quick-details-pr-row");
		const reviewed = rows.find((row) => row.textContent?.includes("#141"))!;
		// The author's own comments and an unanswered request don't count.
		const facepile = within(reviewed).getByTestId("quick-details-pr-reviewers");
		expect(facepile).toHaveAttribute("aria-label", "Reviewed by alice, bob, rabbit[bot]. alice: Approved, bob: Review pending, rabbit[bot]: Review pending");
		expect(facepile).toHaveAttribute("title", "Reviewed by alice, bob, rabbit[bot]\nalice: Approved\nbob: Review pending\nrabbit[bot]: Review pending");
		// Each avatar wears its reviewer's verdict as a dot in GitHub's colour: approved green, asked to look again amber.
		const badges = [...facepile.querySelectorAll<HTMLElement>("[data-review-badge]")];
		expect(badges.map((badge) => badge.dataset.reviewBadge)).toEqual(["approved", "pending", "pending"]);
		expect(badges[0]).toHaveClass("bg-(--color-github-success)");
		expect(badges[1]).toHaveClass("bg-(--color-github-attention)");
		const avatars = facepile.querySelectorAll("img");
		expect(avatars).toHaveLength(3);
		// A re-requested bot keeps its square avatar.
		expect(avatars[2]).toHaveClass("rounded-sm");
		const unreviewed = rows.find((row) => row.textContent?.includes("#142"))!;
		expect(within(unreviewed).queryByTestId("quick-details-pr-reviewers")).toBeNull();
	});

	it("badges a reviewer who asked for changes red and leaves a comment alone unmarked", () => {
		const queryClient = makeQueryClient();
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), {
			prs: [{
				url: "https://github.com/org/repo/pull/141",
				number: 141,
				author: "me",
				ci: { state: "passing", autoInjectCI: false, failingChecks: [], checks: [] },
				review: { reviews: [
					{ reviewerId: "dave", verdict: "changes_requested", submittedAt: "2026-11-23T08:00:00Z", isBot: false },
					{ reviewerId: "erin", verdict: "commented", submittedAt: "2026-11-23T09:00:00Z", isBot: false },
				] },
			}] as unknown as SessionPRSummary[],
			linkedPrs: [],
		});
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={makeSession({ prs: [{ url: "https://github.com/org/repo/pull/141", number: 141, state: "open", ci: "passing", review: "changes_requested", mergeability: "unknown", reviewComments: false, updatedAt: "2026-11-23T08:15:00Z" }] })}
				subagentsAvailable={false}
			/>,
			queryClient,
		);
		const avatars = [...screen.getByTestId("quick-details-pr-reviewers").querySelectorAll<HTMLElement>("[data-review-status]")];
		expect(avatars.map((avatar) => avatar.dataset.reviewStatus)).toEqual(["changes_requested", "commented"]);
		expect(avatars[0].querySelector("[data-review-badge]")).toHaveClass("bg-(--color-github-danger)");
		expect(avatars[1].querySelector("[data-review-badge]")).toBeNull();
	});

	it("opens a PR in the browser on Cmd/Ctrl-click instead of the sidebar", () => {
		useUiStore.setState({ developerMode: true });
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={makeSession()}
				subagentsAvailable={false}
			/>,
		);
		const row = screen.getByTestId("quick-details-pr-row");
		fireEvent.click(row, { metaKey: true, ctrlKey: true });
		expect(openExternalMock).toHaveBeenLastCalledWith("https://github.com/org/repo/pull/42");
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.isOpen).not.toBe(true);
	});

	it("opens a Cloud session's PR in the sidebar's PR view, as a local one", () => {
		useUiStore.setState({ developerMode: true });
		const session = makeSession({
			cloud: { orgId: "org-1" } as WorkspaceSession["cloud"],
			prs: [{
				url: "https://github.com/org/repo/pull/141",
				number: 141,
				state: "open",
				ci: "failing",
				review: "none",
				mergeability: "unstable",
				reviewComments: false,
				updatedAt: "2026-11-23T08:15:00Z",
			}],
		});
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={session}
				subagentsAvailable={false}
			/>,
		);
		openExternalMock.mockClear();
		fireEvent.click(screen.getByTestId("quick-details-pr-row"));
		expect(openExternalMock).not.toHaveBeenCalled();
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.isOpen).toBe(true);
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.openTabs).toContain("pr:https://github.com/org/repo/pull/141");
	});

	it("right-clicking a ready PR's row offers open, Merge, copy and Close, words only", async () => {
		useUiStore.setState({ developerMode: true });
		const queryClient = makeQueryClient();
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), { prs: [menuSummary()], linkedPrs: [] });
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable={false} />,
			queryClient,
		);
		const row = screen.getByTestId("quick-details-pr-row");
		fireEvent.contextMenu(row);
		const menu = await screen.findByRole("menu");
		// Each row with the letter that runs it while the menu is open; Close, which discards, takes none.
		expect(menuRows(menu)).toEqual([
			["Open", "O"], ["Open on GitHub", "G"],
			["Merge", "M"],
			["Copy link", "C"], ["Copy branch name", "B"],
			["Close pull request", null],
		]);
		// The row stays lit while its menu is open.
		expect(row).toHaveAttribute("data-state", "open");
		fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy branch name" }));
		expect(writeTextMock).toHaveBeenLastCalledWith("ao/sess-1/pr-menus");

		fireEvent.contextMenu(row);
		fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Open on GitHub" }));
		expect(openExternalMock).toHaveBeenLastCalledWith("https://github.com/org/repo/pull/42");

		const tabs = renderHook(() => usePRTabs("sess-1"));
		fireEvent.contextMenu(row);
		fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Open" }));
		expect(tabs.result.current.sidebar?.url).toBe("https://github.com/org/repo/pull/42");
	});

	it("merges a ready PR from its menu with the repository's method, pinned to its head", async () => {
		const queryClient = makeQueryClient();
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), { prs: [menuSummary()], linkedPrs: [] });
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable={false} />,
			queryClient,
		);
		fireEvent.contextMenu(screen.getByTestId("quick-details-pr-row"));
		fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Merge" }));
		await act(async () => {});
		expect(postMock).toHaveBeenCalledWith("/api/v1/prs/{id}/merge", {
			params: { path: { id: "42" } },
			body: { prUrl: "https://github.com/org/repo/pull/42", expectedHeadSha: "a".repeat(40), method: "squash", allowNoChecks: true },
		});
		// The row turns merged at once; the next sync confirms it.
		expect(queryClient.getQueryData<{ prs: SessionPRSummary[] }>(sessionScmSummaryQueryKey("sess-1", undefined))?.prs[0]?.state).toBe("merged");
	});

	it("offers a blocked GitHub PR Bypass and merge when the account may bypass its rules, only after a confirmation that starts on Cancel", async () => {
		const queryClient = makeQueryClient();
		seedMergeAccess(queryClient, true);
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), { prs: [menuSummary({ ci: { state: "failing", autoInjectCI: false, failingChecks: [], checks: [] } as unknown as SessionPRSummary["ci"] })], linkedPrs: [] });
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable={false} />,
			queryClient,
		);
		fireEvent.contextMenu(screen.getByTestId("quick-details-pr-row"));
		const menu = await screen.findByRole("menu");
		// Bypass and merge takes Merge's place, with no letter, and says what blocks the PR.
		expect(menuRows(menu).map(([label]) => label)).toEqual(["Open", "Open on GitHub", "Bypass and merge", "Copy link", "Copy branch name", "Close pull request"]);
		const anyway = within(menu).getByRole("menuitem", { name: "Bypass and merge" });
		expect(anyway).not.toHaveAttribute("aria-keyshortcuts");
		expect(anyway).toHaveAttribute("title", "Merging opens once the failing checks pass.");
		fireEvent.click(anyway);
		const dialog = await screen.findByRole("dialog");
		expect(dialog).toHaveTextContent("Bypass rules and merge PR #42?");
		expect(dialog).toHaveTextContent("GitHub only allows it if your account can bypass the rules");
		expect(postMock).not.toHaveBeenCalled();
		// A repeated Enter from the menu lands on Cancel, not the bypass.
		expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
		fireEvent.click(within(dialog).getByRole("button", { name: "Bypass and merge" }));
		await act(async () => {});
		expect(postMock).toHaveBeenCalledWith("/api/v1/prs/{id}/merge", expect.objectContaining({
			body: expect.objectContaining({ admin: true, method: "squash", expectedHeadSha: "a".repeat(40) }),
		}));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it.each(["Merge", "Bypass and merge"])("pins %s to the head at menu open across a PR refresh", async (action) => {
		const bypass = action === "Bypass and merge";
		const message = "PR head changed; refresh before merging";
		postMock.mockResolvedValue({ error: { code: "PR_HEAD_CHANGED", message } });
		const queryClient = makeQueryClient();
		const key = sessionScmSummaryQueryKey("sess-1", undefined);
		const pr = menuSummary();
		if (bypass) {
			seedMergeAccess(queryClient, true);
			pr.ci.state = "failing";
		}
		queryClient.setQueryData(key, { prs: [pr], linkedPrs: [] });
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable={false} />,
			queryClient,
		);
		fireEvent.contextMenu(screen.getByTestId("quick-details-pr-row"));
		const item = within(await screen.findByRole("menu")).getByRole("menuitem", { name: action });
		if (bypass) fireEvent.click(item);
		const dialog = bypass ? await screen.findByRole("dialog") : null;

		const refreshed = { ...pr, headSha: "b".repeat(40), title: "Updated PR" };
		queryClient.setQueryData(key, { prs: [refreshed], linkedPrs: [] });
		await waitFor(() => expect(screen.getByTestId("quick-details-pr-row")).toHaveTextContent(refreshed.title));
		fireEvent.click(dialog ? within(dialog).getByRole("button", { name: action }) : item);
		await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/v1/prs/{id}/merge", expect.objectContaining({
			body: expect.objectContaining({ expectedHeadSha: pr.headSha }),
		})));
		if (dialog) expect(await within(dialog).findByText(message)).toBeInTheDocument();
	});

	it("greys out a blocked GitHub PR's Merge with the reason when the account can't bypass its rules", async () => {
		const queryClient = makeQueryClient();
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), { prs: [menuSummary({ ci: { state: "failing", autoInjectCI: false, failingChecks: [], checks: [] } as unknown as SessionPRSummary["ci"] })], linkedPrs: [] });
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable={false} />,
			queryClient,
		);
		// Asked when the row shows, not when the menu opens.
		await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/v1/prs/{id}/merge-access", { params: { path: { id: "42" }, query: { prUrl: "https://github.com/org/repo/pull/42" } } }));
		fireEvent.contextMenu(screen.getByTestId("quick-details-pr-row"));
		const menu = await screen.findByRole("menu");
		expect(within(menu).queryByRole("menuitem", { name: "Bypass and merge" })).toBeNull();
		const merge = within(menu).getByRole("menuitem", { name: "Merge" });
		expect(merge).toHaveAttribute("data-disabled");
		expect(merge).toHaveAttribute("title", "Merging opens once the failing checks pass.");
	});

	it.each(["allowed", "denied", "failed", "dismissed"])("waits for merge access on the first right-click (%s)", async (outcome) => {
		let answer: (value: unknown) => void = () => {};
		getMock.mockImplementation((path: string) => path === "/api/v1/prs/{id}/merge-access"
			? new Promise((resolve) => { answer = resolve; })
			: Promise.reject(new Error(`unexpected GET ${path}`)));
		const queryClient = makeQueryClient();
		if (outcome === "failed") {
			seedMergeAccess(queryClient, true);
			await queryClient.invalidateQueries({ queryKey: ["pr-merge-access"] });
		}
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), { prs: [menuSummary({ ci: { state: "failing", autoInjectCI: false, failingChecks: [], checks: [] } as unknown as SessionPRSummary["ci"] })], linkedPrs: [] });
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable={false} />,
			queryClient,
		);
		await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/v1/prs/{id}/merge-access", expect.anything()));
		fireEvent.contextMenu(screen.getByTestId("quick-details-pr-row"));
		expect(screen.queryByRole("menu")).toBeNull();
		if (outcome === "dismissed") fireEvent.keyDown(window, { key: "Escape" });
		await act(async () => {
			answer(outcome === "failed" ? { data: undefined, error: { error: { message: "Unavailable" } } } : { data: { canMergeAsAdmin: outcome !== "denied" }, error: undefined });
		});
		if (outcome === "dismissed") {
			await waitFor(() => expect(queryClient.isFetching({ queryKey: ["pr-merge-access"] })).toBe(0));
			expect(screen.queryByRole("menu")).toBeNull();
			return;
		}
		const menu = await screen.findByRole("menu");
		if (outcome === "allowed") {
			expect(within(menu).getByRole("menuitem", { name: "Bypass and merge" })).toBeInTheDocument();
		} else {
			expect(within(menu).getByRole("menuitem", { name: "Merge" })).toHaveAttribute("data-disabled");
		}
	});

	it("never offers a conflicting PR Bypass and merge, since bypassing the rules can't resolve conflicts", async () => {
		const queryClient = makeQueryClient();
		seedMergeAccess(queryClient, true, "passing");
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), { prs: [menuSummary({ mergeability: { state: "conflicting" } as unknown as SessionPRSummary["mergeability"] })], linkedPrs: [] });
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable={false} />,
			queryClient,
		);
		fireEvent.contextMenu(screen.getByTestId("quick-details-pr-row"));
		const menu = await screen.findByRole("menu");
		expect(within(menu).queryByRole("menuitem", { name: "Bypass and merge" })).toBeNull();
		expect(within(menu).getByRole("menuitem", { name: "Merge" })).toHaveAttribute("data-disabled");
		expect(getMock).not.toHaveBeenCalledWith("/api/v1/prs/{id}/merge-access", expect.anything());
	});

	it("does not ask about bypassing the rules for a PR that can merge", async () => {
		const queryClient = makeQueryClient();
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), { prs: [menuSummary()], linkedPrs: [] });
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable={false} />,
			queryClient,
		);
		fireEvent.contextMenu(screen.getByTestId("quick-details-pr-row"));
		await screen.findByRole("menu");
		expect(getMock).not.toHaveBeenCalledWith("/api/v1/prs/{id}/merge-access", expect.anything());
	});

	it("greys out a blocked GitLab MR's Merge with the reason, since it has no bypass", async () => {
		const queryClient = makeQueryClient();
		queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), { prs: [menuSummary({ ci: { state: "failing", autoInjectCI: false, failingChecks: [], checks: [] } as unknown as SessionPRSummary["ci"], provider: "gitlab" })], linkedPrs: [] });
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable={false} />,
			queryClient,
		);
		fireEvent.contextMenu(screen.getByTestId("quick-details-pr-row"));
		const merge = within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Merge" });
		expect(merge).toHaveAttribute("data-disabled");
		expect(merge).toHaveAttribute("title", "Merging opens once the failing checks pass.");
	});

	it("puts the next step in Merge's place: Ready for review on a draft, Reopen when closed, nothing once merged or queued", async () => {
		const actionRows = async (over: Partial<SessionPRSummary>) => {
			const queryClient = makeQueryClient();
			queryClient.setQueryData(sessionScmSummaryQueryKey("sess-1", undefined), { prs: [menuSummary(over)], linkedPrs: [] });
			const view = renderWithProviders(
				<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={makeSession()} subagentsAvailable={false} />,
				queryClient,
			);
			fireEvent.contextMenu(screen.getByTestId("quick-details-pr-row"));
			const labels = menuRows(await screen.findByRole("menu")).map(([label]) => label);
			view.unmount();
			return labels;
		};
		expect(await actionRows({ state: "draft" })).toEqual(["Open", "Open on GitHub", "Ready for review", "Copy link", "Copy branch name", "Close pull request"]);
		expect(await actionRows({ state: "closed" })).toEqual(["Open", "Open on GitHub", "Reopen pull request", "Copy link", "Copy branch name"]);
		expect(await actionRows({ state: "merged" })).toEqual(["Open", "Open on GitHub", "Copy link", "Copy branch name"]);
		expect(await actionRows({ mergeQueue: { state: "queued", position: 2 } } as Partial<SessionPRSummary>)).toEqual(["Open", "Open on GitHub", "Copy link", "Copy branch name", "Close pull request"]);
	});

	it("a Cloud PR row's menu opens its PR view as well as the provider", async () => {
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={makeSession({ cloud: { orgId: "org-1" } as WorkspaceSession["cloud"] })}
				subagentsAvailable={false}
			/>,
		);
		fireEvent.contextMenu(screen.getByTestId("quick-details-pr-row"));
		const menu = await screen.findByRole("menu");
		// Without the PR summary there is no branch to copy.
		expect(menuRows(menu)).toEqual([["Open", "O"], ["Open on GitHub", "G"], ["Copy link", "C"]]);
		fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy link" }));
		expect(writeTextMock).toHaveBeenLastCalledWith("https://github.com/org/repo/pull/42");
	});

	it("triggers archive from the actions menu without turning off global quick details", () => {
		const session = makeSession();
		const onClose = vi.fn();
		const onRequestArchive = vi.fn();

		renderWithProviders(
			<SessionQuickDetailsPanel
				onClose={onClose}
				onOpenInspectorView={vi.fn()}
				onRequestArchive={onRequestArchive}
				orchestrator={false}
				session={session}
				subagentsAvailable={false}
			/>,
		);

		fireEvent.pointerDown(screen.getByTestId("quick-details-actions-trigger"), { button: 0, ctrlKey: false });
		fireEvent.click(screen.getByRole("menuitem", { name: /archive/i }));

		expect(onRequestArchive).toHaveBeenCalledTimes(1);
		expect(onClose).not.toHaveBeenCalled();
	});

	it("forwards the resolved hostId prop to artifact preview thumbnails when session.hostId is unset", () => {
		const session = makeSession({ hostId: undefined });

		renderWithProviders(
			<SessionQuickDetailsPanel
				hostId="remote-host-1"
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={session}
				subagentsAvailable={false}
			/>,
		);

		expect(screen.getByTestId("mock-artifact-thumb")).toHaveAttribute("data-host-id", "remote-host-1");
	});

	it("shows a local HTML artifact as its cached 16:10 snapshot instead of a live page", () => {
		const html = { id: "art-html", kind: "html" as const, name: "proto.html", path: "proto.html", size: 120, updatedAt: "2026-11-23T08:00:00Z", registered: true };
		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={makeSession({ hostId: undefined, artifactFiles: [html] })}
				subagentsAvailable={false}
			/>,
		);

		expect(screen.getByTestId("mock-artifact-snapshot")).toHaveAttribute("data-size", "16:10");
		expect(screen.queryByTestId("mock-artifact-thumb")).not.toBeInTheDocument();
	});
});

describe("SessionQuickDetailsPanel change totals", () => {
	it("reads a Cloud worker's change totals again on the session's events", async () => {
		const getWorkspaceReview = vi.fn(async () => ({ files: [], summary: { files: 2, additions: 3, deletions: 1 } }));
		cloudCp.value = { client: { getWorkspaceReview }, ready: true, baseUrl: "https://cloud.example.test" };
		summaryListeners.length = 0;
		try {
			const view = renderWithProviders(
				<SessionQuickDetailsPanel
					onOpenInspectorView={vi.fn()}
					orchestrator={false}
					session={makeSession({ cloud: { orgId: "org-1" } as WorkspaceSession["cloud"], runtimeConnected: true })}
					subagentsAvailable
				/>,
			);
			await waitFor(() => expect(getWorkspaceReview).toHaveBeenCalledWith("org-1", "sess-1"));
			expect(summaryListeners.at(-1)).toEqual({ orgId: "org-1", sessionId: "sess-1", enabled: true });
			view.unmount();
		} finally {
			cloudCp.value = { client: {}, ready: false, baseUrl: "" };
		}
	});

	it("leaves an orchestrator's panel, which shows no totals, off the session's events", () => {
		summaryListeners.length = 0;
		renderWithProviders(
			<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator session={makeSession({ cloud: { orgId: "org-1" } as WorkspaceSession["cloud"], runtimeConnected: true })} subagentsAvailable />,
		);
		expect(summaryListeners.some((call) => call.enabled)).toBe(false);
	});
});

describe("SessionQuickDetailsFloatingPanel and SessionQuickDetailsTrigger", () => {
	it("renders as a top-right floating card with equal inset and concentric radius (button radius + inner padding)", () => {
		const onDismiss = vi.fn();
		const { container, rerender } = renderWithProviders(
			<>
				<SessionQuickDetailsTrigger isOpen onToggle={vi.fn()} />
				<SessionQuickDetailsFloatingPanel isOpen onDismiss={onDismiss} reserveSpace sessionKey="s1">
					<div>Card body</div>
				</SessionQuickDetailsFloatingPanel>
			</>,
		);

		const card = screen.getByTestId("panel-quick-details");
		const gap = container.querySelector('[data-slot="quick-details-gap"]') as HTMLElement;
		expect(card).toHaveAttribute("data-state", "expanded");
		expect(card).toHaveAttribute("data-mode", "docked");
		expect(card.style.top).toBe(`${QUICK_DETAILS_INSET_PX}px`);
		expect(card.style.right).toBe(`${QUICK_DETAILS_INSET_PX}px`);
		expect(card.style.borderRadius).toBe(`var(--quick-details-radius, calc(var(--radius-md) + ${QUICK_DETAILS_INNER_PADDING_PX}px))`);
		expect(gap.style.width).toBe(`${QUICK_DETAILS_RESERVE_PX}px`);
		expect(screen.getByText("Card body")).toBeInTheDocument();

		// Narrow mode: exact same top-right card, no reserved horizontal width, dismisses on Escape.
		rerender(
			<QueryClientProvider client={makeQueryClient()}>
				<TooltipProvider>
					<SessionQuickDetailsTrigger isOpen onToggle={vi.fn()} />
					<SessionQuickDetailsFloatingPanel isOpen onDismiss={onDismiss} reserveSpace={false} sessionKey="s1">
						<div>Card body</div>
					</SessionQuickDetailsFloatingPanel>
				</TooltipProvider>
			</QueryClientProvider>,
		);

		expect(card).toHaveAttribute("data-mode", "floating");
		expect(card.style.top).toBe(`${QUICK_DETAILS_INSET_PX}px`);
		expect(card.style.right).toBe(`${QUICK_DETAILS_INSET_PX}px`);
		expect(gap.style.width).toBe("0px");

		// Escape does not dismiss floating Quick Details while a dialog or menu is open.
		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		document.body.appendChild(dialog);
		try {
			fireEvent.keyDown(document, { key: "Escape" });
			expect(onDismiss).not.toHaveBeenCalled();
		} finally {
			dialog.remove();
		}

		fireEvent.keyDown(document, { key: "Escape" });
		expect(onDismiss).toHaveBeenCalledTimes(1);
	});

	it("dismisses a floating card only on clicks inside its session, not elsewhere in the app", () => {
		const onDismiss = vi.fn();
		render(
			<QueryClientProvider client={makeQueryClient()}>
				<TooltipProvider>
					<nav data-testid="app-sidebar"><button type="button">Another session</button></nav>
					<div className="session-split">
						<div data-testid="session-chat">Chat</div>
						<SessionQuickDetailsFloatingPanel isOpen onDismiss={onDismiss} reserveSpace={false} sessionKey="s1">
							<div>Card body</div>
						</SessionQuickDetailsFloatingPanel>
					</div>
				</TooltipProvider>
			</QueryClientProvider>,
		);

		// Switching sessions from the sidebar keeps the global panel open.
		fireEvent.pointerDown(screen.getByRole("button", { name: "Another session" }));
		expect(onDismiss).not.toHaveBeenCalled();
		fireEvent.pointerDown(screen.getByText("Card body"));
		expect(onDismiss).not.toHaveBeenCalled();
		fireEvent.pointerDown(screen.getByTestId("session-chat"));
		expect(onDismiss).toHaveBeenCalledTimes(1);
	});

	it("keeps quick details open globally by default across sessions while pausing behind an open right sidebar", () => {
		expect(useUiStore.getState().isQuickDetailsOpen).toBe(true);

		// Opening the right sidebar in one session pauses quick details there without turning off the global preference.
		act(() => {
			useUiStore.getState().toggleInspector("s1");
		});
		expect(useUiStore.getState().inspectorSessions.s1?.isOpen).toBe(true);
		expect(useUiStore.getState().isQuickDetailsOpen).toBe(true);

		// Closing the right sidebar returns to quick details; other sessions remain unaffected.
		act(() => {
			useUiStore.getState().toggleInspector("s1");
		});
		expect(useUiStore.getState().inspectorSessions.s1?.isOpen).toBe(false);
		expect(useUiStore.getState().isQuickDetailsOpen).toBe(true);

		// Toggling quick details while paused behind an open right sidebar closes that session's right sidebar and keeps global state open.
		act(() => {
			useUiStore.getState().setInspectorOpen("s1", true);
		});
		act(() => {
			useUiStore.getState().toggleQuickDetails("s1", { closeInspector: true });
		});
		expect(useUiStore.getState().inspectorSessions.s1?.isOpen).toBe(false);
		expect(useUiStore.getState().isQuickDetailsOpen).toBe(true);

		// Toggling quick details while visible turns the global preference off across every session.
		act(() => {
			useUiStore.getState().toggleQuickDetails("s1", { closeInspector: true });
		});
		expect(useUiStore.getState().isQuickDetailsOpen).toBe(false);
		expect(window.localStorage.getItem("ao.quickDetails.open")).toBe("false");

		act(() => {
			useUiStore.getState().toggleQuickDetails("s2", { closeInspector: true });
		});
		expect(useUiStore.getState().isQuickDetailsOpen).toBe(true);
		expect(window.localStorage.getItem("ao.quickDetails.open")).toBe("true");
	});

	it("uses handover transition when switching directly between quick details and the right sidebar inside the shared container, and slide transition for standalone toggles", () => {
		const queryClient = makeQueryClient();
		const { container, rerender } = renderWithProviders(
			<SessionQuickDetailsFloatingPanel
				embedded
				inspectorOpen={false}
				isOpen
				reserveSpace
				sessionKey="s1"
			>
				<div>Card body</div>
			</SessionQuickDetailsFloatingPanel>,
			queryClient,
		);

		const card = screen.getByTestId("panel-quick-details");
		// Embedded mode relies on SessionInspectorRail's single shared gap — no duplicate spacer.
		expect(container.querySelector('[data-slot="quick-details-gap"]')).toBeNull();
		expect(card).toHaveAttribute("data-embedded", "true");
		expect(card).toHaveAttribute("data-transition", "slide");

		// Opening the right sidebar while quick details is visible switches to handover mode.
		rerender(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<SessionQuickDetailsFloatingPanel
						embedded
						inspectorOpen
						isOpen={false}
						reserveSpace
						sessionKey="s1"
					>
						<div>Card body</div>
					</SessionQuickDetailsFloatingPanel>
				</TooltipProvider>
			</QueryClientProvider>,
		);

		expect(card).toHaveAttribute("data-state", "collapsed");
		expect(card).toHaveAttribute("data-motion", "instant");
		expect(card).toHaveAttribute("data-transition", "handover");

		// Closing the right sidebar returns to quick details in handover mode too.
		rerender(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<SessionQuickDetailsFloatingPanel
						embedded
						inspectorOpen={false}
						isOpen
						reserveSpace
						sessionKey="s1"
					>
						<div>Card body</div>
					</SessionQuickDetailsFloatingPanel>
				</TooltipProvider>
			</QueryClientProvider>,
		);

		expect(card).toHaveAttribute("data-state", "expanded");
		expect(card).toHaveAttribute("data-motion", "instant");
		expect(card).toHaveAttribute("data-transition", "handover");

		// Closing quick details on its own (inspector stays closed) uses slide mode.
		rerender(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<SessionQuickDetailsFloatingPanel
						embedded
						inspectorOpen={false}
						isOpen={false}
						reserveSpace
						sessionKey="s1"
					>
						<div>Card body</div>
					</SessionQuickDetailsFloatingPanel>
				</TooltipProvider>
			</QueryClientProvider>,
		);

		expect(card).toHaveAttribute("data-state", "collapsed");
		expect(card).toHaveAttribute("data-motion", "animated");
		expect(card).toHaveAttribute("data-transition", "slide");
	});
});

describe("SessionQuickDetailsPanel Cloud changes", () => {
	const baseUrl = "https://cloud.example";
	const review = (summary: CloudCpWorkspaceReviewResponse["summary"], extra: Partial<CloudCpWorkspaceReviewResponse> = {}): CloudCpWorkspaceReviewResponse => ({
		workspaceVersion: "v1",
		files: [],
		truncated: false,
		sections: { unstaged: [], staged: [], untracked: [], committed: [] },
		commits: [],
		summary,
		...extra,
	});
	const cloudSession = () => makeSession({ cloud: { orgId: "org-1" } as WorkspaceSession["cloud"], runtimeConnected: true, prs: [], artifactFiles: [] });
	const advance = (ms: number) => act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});

	afterEach(() => {
		vi.useRealTimers();
		resetCloudWorkerStartingForTests();
		cloudCp.value = { client: {}, ready: false, baseUrl: "" };
	});

	// The control plane serves the summary it kept while the worker reads a
	// fresh one, with its age. Under a minute it reads as current; older, the
	// row says when it was read, in the file count's place so the row does not
	// grow; a fresh summary brings the file count back.
	it("says how long ago a kept summary was read once it is a minute old", async () => {
		vi.useFakeTimers();
		const totals = { files: 2, additions: 12, deletions: 3 };
		const answers = [review(totals, { resultAgeSeconds: 30 }), review(totals, { resultAgeSeconds: 125 }), review(totals)];
		const getWorkspaceReview = vi.fn(async () => answers.shift() ?? review(totals));
		cloudCp.value = { client: { getWorkspaceReview }, ready: true, baseUrl };
		renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={cloudSession()} subagentsAvailable={false} />);
		const row = () => screen.getByTestId("quick-details-changes-row");

		await advance(0);
		expect(within(row()).getByText("+12")).toBeInTheDocument();
		expect(screen.queryByTestId("quick-details-changes-age")).not.toBeInTheDocument();
		expect(within(row()).getByText("2 files")).toBeInTheDocument();

		// Past the next poll (the interval +20% at most, lib/cloud-poll), so its answer has reached the panel.
		const pastNextPoll = REVIEW_SUMMARY_POLL_MS * 1.2 + 500;
		await advance(pastNextPoll);
		expect(getWorkspaceReview).toHaveBeenCalledTimes(2);
		expect(screen.getByTestId("quick-details-changes-age")).toHaveTextContent("2 min. ago");
		expect(row()).toHaveAccessibleName(/^Changes\s*2 min\. ago\s*12 lines added, 3 lines deleted$/);

		await advance(pastNextPoll);
		expect(getWorkspaceReview).toHaveBeenCalledTimes(3);
		expect(screen.queryByTestId("quick-details-changes-age")).not.toBeInTheDocument();
		expect(row()).toHaveAccessibleName(/^Changes\s*2 files\s*12 lines added, 3 lines deleted$/);
	});

	it("goes on aging a kept summary while no other answer comes", async () => {
		vi.useFakeTimers();
		const totals = { files: 2, additions: 12, deletions: 3 };
		// The next reads never answer.
		const getWorkspaceReview = vi.fn(() => (getWorkspaceReview.mock.calls.length === 1 ? Promise.resolve(review(totals, { resultAgeSeconds: 30 })) : new Promise<never>(() => undefined)));
		cloudCp.value = { client: { getWorkspaceReview }, ready: true, baseUrl };
		renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={cloudSession()} subagentsAvailable={false} />);
		await advance(0);
		await advance(29_000);
		expect(screen.queryByTestId("quick-details-changes-age")).not.toBeInTheDocument();
		await advance(2_000);
		expect(screen.getByTestId("quick-details-changes-age")).toHaveTextContent("1 min. ago");
		await advance(3 * 60_000);
		expect(screen.getByTestId("quick-details-changes-age")).toHaveTextContent("4 min. ago");
	});

	// Quick details and the Changes panel read one cache entry. Each reader's
	// own poll timer used to keep its own pace, so a quick-details poll kept a
	// failing summary asked after the panel's backoff had stopped.
	it("stops polling the shared summary for quick details and the Changes panel after repeated failures", async () => {
		vi.useFakeTimers();
		const getWorkspaceReview = vi.fn(async () => {
			throw new CloudCpError("The worker is still reading the workspace's changes.", { status: 429, code: "WORKSPACE_REVIEW_PREPARING", retryAfterMs: 5_000 });
		});
		const client = { getWorkspaceReview } as unknown as CloudCpClient;
		cloudCp.value = { client, ready: true, baseUrl };
		const session = cloudSession();
		const queryClient = makeQueryClient();
		// The Changes panel's summary, as the Files panel reads it.
		const changesPanel = cloudWorkspaceReviewSummaryQueryOptions({ client, baseUrl, orgId: "org-1", sessionId: session.id, enabled: true, visible: true });
		const unsubscribe = new QueryObserver(queryClient, changesPanel as never).subscribe(() => undefined);
		renderWithProviders(<SessionQuickDetailsPanel onOpenInspectorView={vi.fn()} orchestrator={false} session={session} subagentsAvailable={false} />, queryClient);
		try {
			await advance(30 * 60_000);
			expect(queryClient.getQueryCache().findAll({ queryKey: ["cloud-workspace-review"] })).toHaveLength(1);
			expect(getWorkspaceReview).toHaveBeenCalledTimes(REVIEW_SUMMARY_MAX_FAILED_POLLS);
			expect(reviewSummaryPollingStopped(queryClient.getQueryCache().find({ queryKey: changesPanel.queryKey, exact: true }))).toBe(true);

			// Stopped for both readers: nothing more is sent on its own.
			await advance(60 * 60_000);
			expect(getWorkspaceReview).toHaveBeenCalledTimes(REVIEW_SUMMARY_MAX_FAILED_POLLS);
			// No totals yet, and not mistaken for a clean workspace.
			expect(screen.queryByTestId("quick-details-diff-stats")).not.toBeInTheDocument();
			expect(within(screen.getByTestId("quick-details-changes-row")).queryByText("No changes")).not.toBeInTheDocument();
		} finally {
			unsubscribe();
		}
	});
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { conversationModelsQueryKey, conversationQueryKey } from "../hooks/useConversation";
import { sessionWorkspaceFilesQueryKey, type WorkspaceFilesResponse } from "../hooks/useSessionWorkspaceFiles";
import { resetPRTabs, usePRTabs } from "../lib/pr-tabs";
import { sessionScmSummaryQueryKey, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import {
	QUICK_DETAILS_INNER_PADDING_PX,
	QUICK_DETAILS_INSET_PX,
	QUICK_DETAILS_RESERVE_PX,
	SessionQuickDetailsFloatingPanel,
	SessionQuickDetailsPanel,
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

const openExternalMock = vi.fn().mockResolvedValue(undefined);

vi.mock("../lib/bridge", () => ({
	aoBridge: {
		app: {
			openExternal: (...args: unknown[]) => openExternalMock(...args),
		},
		clipboard: {
			writeText: vi.fn().mockResolvedValue(undefined),
		},
		editorHandoff: {
			getState: vi.fn().mockResolvedValue({ workspaceAvailable: true, targets: [] }),
			open: vi.fn().mockResolvedValue(undefined),
			copyWorkspacePath: vi.fn().mockResolvedValue(undefined),
		},
	},
}));

vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: {}, ready: false, baseUrl: "" }),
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

beforeEach(() => {
	openExternalMock.mockClear();
	window.localStorage.removeItem("ao.quickDetails.open");
	useUiStore.setState({ developerMode: false, inspectorSessions: {}, isQuickDetailsOpen: true, modularSidebar: false });
	resetPRTabs();
});

describe("SessionQuickDetailsPanel", () => {
	it("shows project, diff stats, separate status & agent/model rows, PR, artifact previews, and quick links without Browser", () => {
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
		queryClient.setQueryData(conversationQueryKey(session.id), {
			pages: [{ settings: { model: "claude-opus-5-5", reasoningEffort: "medium" } }],
			pageParams: [undefined],
		});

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

		// Agent/model row is rendered with human-readable model + effort, without a separate status row above it.
		expect(screen.queryByTestId("quick-details-status-row")).not.toBeInTheDocument();
		expect(screen.getByTestId("quick-details-agent-row")).toHaveTextContent("Claude Code");
		expect(screen.getByTestId("quick-details-agent")).toHaveTextContent("Opus 5.5Medium");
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
		useUiStore.setState({ developerMode: true, modularSidebar: true });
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
		// A long title wraps once at most.
		expect(titled.querySelector("[data-quick-row-label]")).toHaveClass("line-clamp-2");
		expect(within(titled).getByText("1/3 checks failing")).toHaveClass("sr-only");
		expect(titled.querySelector('[data-checks-state="failed"]')).toHaveTextContent("1/3");
		const untitled = rows.find((row) => row.textContent?.includes("#142"))!;
		expect(untitled).toHaveTextContent("2/3 checks passed");
		expect(untitled.querySelector('[data-checks-state="running"]')).not.toBeNull();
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
		expect(within(reviewed).getByTestId("quick-details-pr-reviewers")).toHaveAttribute("aria-label", "Reviewed by alice, bob, rabbit[bot]");
		const avatars = within(reviewed).getByTestId("quick-details-pr-reviewers").querySelectorAll("img");
		expect(avatars).toHaveLength(3);
		// A re-requested bot keeps its square avatar.
		expect(avatars[2]).toHaveClass("rounded-sm");
		const unreviewed = rows.find((row) => row.textContent?.includes("#142"))!;
		expect(within(unreviewed).queryByTestId("quick-details-pr-reviewers")).toBeNull();
	});

	it("opens a PR in the browser on Cmd/Ctrl-click instead of the sidebar", () => {
		useUiStore.setState({ developerMode: true, modularSidebar: true });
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

	it("opens a Cloud session's PR on its provider, which has no sidebar PR view", () => {
		useUiStore.setState({ developerMode: true, modularSidebar: true });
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
		fireEvent.click(screen.getByTestId("quick-details-pr-row"));
		expect(openExternalMock).toHaveBeenLastCalledWith("https://github.com/org/repo/pull/141");
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.isOpen).not.toBe(true);
	});

	it("updates model and effort reactively when conversation cache populates or changes after mount", () => {
		const session = makeSession();
		const queryClient = makeQueryClient();

		renderWithProviders(
			<SessionQuickDetailsPanel
				onOpenInspectorView={vi.fn()}
				orchestrator={false}
				session={session}
				subagentsAvailable={false}
			/>,
			queryClient,
		);

		expect(screen.queryByTestId("quick-details-agent")).not.toBeInTheDocument();

		act(() => {
			queryClient.setQueryData(conversationModelsQueryKey(session.id), [
				{ id: "claude-sonnet-4-5", displayName: "Sonnet 4.5", defaultEffort: "high" },
			]);
			queryClient.setQueryData(conversationQueryKey(session.id), {
				pages: [{ settings: { model: "claude-sonnet-4-5" } }],
				pageParams: [undefined],
			});
		});

		expect(screen.getByTestId("quick-details-agent")).toHaveTextContent("Sonnet 4.5High");

		act(() => {
			queryClient.setQueryData(conversationQueryKey(session.id), {
				pages: [{ settings: { model: "claude-opus-5-5", reasoningEffort: "low" } }],
				pageParams: [undefined],
			});
		});

		expect(screen.getByTestId("quick-details-agent")).toHaveTextContent("Opus 5.5Low");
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

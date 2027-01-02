import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../i18n";
import type { ArtifactRow } from "../lib/artifacts";
import type { SessionLinkSource } from "../lib/use-session-link-navigation";
import type { PullRequestFacts, SessionArtifact, WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { ArtifactLinkPreviewCard, SessionLinkPreviewCard } from "./SessionLinkPreviewCard";

const mocks = vi.hoisted(() => ({ source: vi.fn(), dismiss: vi.fn(), local: [] as WorkspaceSummary[], remote: [] as WorkspaceSummary[], connected: [] as string[], pending: [] as string[] }));

vi.mock("../hooks/useOrchestratorMode", () => ({ useOrchestratorMode: () => "v1" }));
vi.mock("./ArtifactThumbnail", () => ({
	ArtifactThumbnail: ({ row, excerpt }: { row: ArtifactRow; excerpt?: boolean }) => <i data-testid="picture" data-drawn-by={excerpt ? "excerpt" : "page"} data-place={row.cloud ? "cloud" : row.hostId ?? "local"} />,
}));
vi.mock("./ArtifactSnapshotThumbnail", () => ({
	ArtifactSnapshotThumbnail: ({ row }: { row: ArtifactRow }) => <i data-testid="picture" data-drawn-by="snapshot" data-place={row.cloud ? "cloud" : row.hostId ?? "local"} />,
}));

vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: mocks.local, isLoading: false, isError: false, cloudSources: { own: "ready", shared: "ready" } }),
	useRemoteWorkspaces: () => ({ data: mocks.remote, pendingHostIds: mocks.pending, failedHostIds: [], loadedSessionHostIds: mocks.connected }),
}));

vi.mock("../lib/use-session-link-navigation", () => ({
	useSessionLinkSource: (...args: unknown[]) => mocks.source(...args),
}));

vi.mock("./ui/hover-card", () => ({
	HoverCardContent: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
		<div {...props}>{children}</div>
	),
	useHoverCardDismiss: () => mocks.dismiss,
}));

function pr(
	number: number,
	overrides: Partial<PullRequestFacts> = {},
): PullRequestFacts {
	return {
		url: `https://github.com/OrchestratorInc/agent-orchestrator/pull/${number}`,
		number,
		state: "open",
		ci: "passing",
		review: "none",
		mergeability: "unknown",
		reviewComments: false,
		updatedAt: "2026-10-08T10:00:00Z",
		...overrides,
	};
}

function session(overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return {
		id: "worker-367",
		workspaceId: "project-a",
		workspaceName: "Agent Orchestrator",
		title: "Implement worker link previews",
		provider: "codex",
		kind: "worker",
		status: "working",
		displayStatus: "Implementing",
		updatedAt: "2026-10-08T10:00:00Z",
		prs: [],
		...overrides,
	};
}

function workspace(worker: WorkspaceSession): WorkspaceSummary {
	return { id: worker.workspaceId, name: worker.workspaceName, path: "/repo", sessions: [worker] };
}

function source(overrides: Partial<SessionLinkSource> = {}): SessionLinkSource {
	return { ready: true, isLoading: false, isError: false, workspaces: [], ...overrides };
}

describe("SessionLinkPreviewCard", () => {
	beforeEach(() => {
		mocks.source.mockReset();
		mocks.dismiss.mockReset();
		mocks.source.mockReturnValue(source());
	});

	it("resolves the card from the chat source host", () => {
		const remote = session({ title: "Remote worker" });
		mocks.source.mockReturnValue(source({ workspaces: [workspace(remote)] }));

		render(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" sourceHostId="box-a" />);

		expect(mocks.source).toHaveBeenCalledWith("box-a", undefined);
		expect(screen.getByText("Remote worker")).toBeInTheDocument();
	});

	it.each([["orchestrator", "v2", true], ["orchestrator", "v1", false], ["worker", "v2", false]] as const)("draws a %s's card in %s with the bot's mascot: %s", (kind, cloudOrchestratorMode, mascot) => {
		const identity = { name: "Nova", color: "teal", nameSet: true, setUp: true };
		mocks.source.mockReturnValue(source({ workspaces: [{ ...workspace(session({ kind })), identity, cloudOrchestratorMode }] }));
		const { container } = render(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" />);
		expect(container.querySelector("[data-figure]") !== null).toBe(mascot);
	});

	it("keeps stale session data visible when the source refresh fails", () => {
		const stale = session({ title: "Cached worker" });
		mocks.source.mockReturnValue(source({ isError: true, ready: false, workspaces: [workspace(stale)] }));

		render(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" />);

		expect(screen.getByText("Cached worker")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("renders distinct loading, failed, and unavailable states", () => {
		mocks.source.mockReturnValue(source({ isLoading: true, ready: false }));
		const view = render(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" />);
		expect(screen.getByRole("status", { name: "Checking…" })).toBeInTheDocument();

		mocks.source.mockReturnValue(source({ isError: true, ready: false }));
		view.rerender(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" />);
		expect(screen.getByRole("alert")).toHaveTextContent("Could not load sessions");

		mocks.source.mockReturnValue(source());
		view.rerender(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" />);
		expect(screen.getByRole("status")).toHaveTextContent("Session not found");
		expect(screen.getByRole("status")).toHaveTextContent("worker-367");
		expect(screen.queryByText(/sidebar/i)).not.toBeInTheDocument();
	});

	describe("in a chat on another machine that does not have the session", () => {
		const here = workspace(session({ title: "On this Mac" }));
		const onBox = (hostId: string) => ({ ...workspace(session({ title: `On ${hostId}` })), hostId });
		const show = (href = "ao://sessions/project-a/worker-367") => render(
			<QueryClientProvider client={new QueryClient()}><SessionLinkPreviewCard href={href} sourceHostId="meow" /></QueryClientProvider>,
		);
		beforeEach(() => Object.assign(mocks, { local: [], remote: [], connected: ["meow", "box-b"], pending: [] }));

		it("shows the one other place that has it", () => {
			mocks.local = [here];
			show();
			expect(screen.getByText("On this Mac")).toBeInTheDocument();
		});

		it("never guesses between two places, connected or not", () => {
			Object.assign(mocks, { local: [here], remote: [onBox("box-off")] });
			show();
			expect(screen.getByRole("status")).toHaveTextContent("More than one place has a session with this ID");
		});

		it("waits for a machine whose first list may hold it too", () => {
			Object.assign(mocks, { local: [here], pending: ["box-b"] });
			show();
			expect(screen.getByRole("status", { name: "Checking…" })).toBeInTheDocument();
		});

		it("waits for its own machine's list before looking elsewhere", () => {
			mocks.local = [here];
			mocks.source.mockReturnValue(source({ ready: false }));
			show();
			expect(screen.queryByText("On this Mac")).not.toBeInTheDocument();
			expect(screen.getByRole("status")).toHaveTextContent("Not connected");
		});

		it("says when only a computer that is away has it, or nothing does", () => {
			mocks.remote = [onBox("box-off")];
			const view = show();
			expect(screen.getByRole("status")).toHaveTextContent("Not connected");
			view.unmount();
			mocks.remote = [];
			show();
			expect(screen.getByRole("status")).toHaveTextContent("Not listed on this computer");
			expect(screen.getByRole("status")).toHaveTextContent("worker-367");
		});
	});

	it("shows open for pending readiness and blocked only for real blockers", () => {
		const worker = session({
			prs: [
				pr(1, { ci: "pending" }),
				pr(2, { review: "review_required" }),
				pr(3, { mergeability: "mergeable" }),
				pr(4, { state: "merged", mergeability: "mergeable" }),
			],
		});
		mocks.source.mockReturnValue(source({ workspaces: [workspace(worker)] }));

		const { container } = render(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" />);

		expect(screen.getByText("4 PRs")).toBeInTheDocument();
		expect(screen.getByText("PR #1").parentElement).toHaveTextContent(/open/i);
		expect(screen.getByText("PR #2").parentElement).toHaveTextContent("Blocked");
		expect(screen.getByText("PR #3").parentElement).toHaveTextContent("Ready to merge");
		expect(screen.getByText("PR #4").parentElement).toHaveTextContent(/merged/i);
		const colours = (label: string) => Array.from(screen.getByText(label).parentElement!.children).map((child) => child.className).join(" ");
		expect(colours("PR #3")).toMatch(/bg-status-ready.*text-status-ready/);
		expect(colours("PR #4")).toMatch(/bg-status-merged.*text-status-merged/);
		expect(colours("PR #4")).not.toContain("status-ready");
		expect(container.innerHTML).not.toContain("text-[");
	});

	it("shows a terminated session like any other session, with no resume button", async () => {
		mocks.source.mockReturnValue(source({ workspaces: [workspace(session({ isTerminated: true, status: "terminated", prs: [pr(1)] }))] }));
		const onOpen = vi.fn();

		const { container } = render(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" onOpen={onOpen} />);

		expect(screen.getByText("Implement worker link previews")).toBeInTheDocument();
		expect(screen.getByText("PR #1")).toBeInTheDocument();
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
		await userEvent.click(container.firstElementChild as HTMLElement);
		expect(onOpen).toHaveBeenCalledTimes(1);
	});

	it("closes itself and opens the session when a live card is clicked", async () => {
		mocks.source.mockReturnValue(source({ workspaces: [workspace(session())] }));
		const onOpen = vi.fn();

		const { container } = render(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" onOpen={onOpen} />);
		const card = container.firstElementChild as HTMLElement;
		expect(card).toHaveClass("hover:bg-accent");

		await userEvent.click(card);
		expect(onOpen).toHaveBeenCalledTimes(1);
		// Closed before the session opens: otherwise it outlives its hidden link
		// and is drawn at the window's top-left corner.
		expect(mocks.dismiss).toHaveBeenCalledTimes(1);
		expect(mocks.dismiss.mock.invocationCallOrder[0]).toBeLessThan(onOpen.mock.invocationCallOrder[0]!);
	});

	it("keeps the card inert without a handler", () => {
		mocks.source.mockReturnValue(source({ workspaces: [workspace(session())] }));
		const { container } = render(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" />);
		expect(container.firstElementChild).not.toHaveClass("hover:bg-accent");
	});

	it("localizes the PR count instead of adding an English suffix", () => {
		expect(appI18n.t("pr.count", { count: 1, lng: "es" })).toBe("1 PR");
		expect(appI18n.t("pr.count", { count: 2, lng: "es" })).toBe("2 PR");
	});

	it("formats the updated-at time in the app language, not the OS locale", async () => {
		const worker = session({ updatedAt: new Date(Date.now() - 42 * 60_000).toISOString() });
		mocks.source.mockReturnValue(source({ workspaces: [workspace(worker)] }));
		await appI18n.changeLanguage("zh-CN");
		try {
			render(<SessionLinkPreviewCard href="ao://sessions/project-a/worker-367" />);
			expect(screen.getByText(/42 分钟前$/)).toBeInTheDocument();
		} finally {
			await appI18n.changeLanguage("en");
		}
	});
});

function artifact(overrides: Partial<SessionArtifact> = {}): SessionArtifact {
	return {
		kind: "markdown",
		name: "plan.md",
		path: "plans/plan.md",
		rawUrl: "http://127.0.0.1/raw/plans/plan.md",
		size: 42,
		updatedAt: "2026-10-08T10:00:00Z",
		...overrides,
	};
}

function renderWithQuery(ui: React.ReactElement) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("ArtifactLinkPreviewCard", () => {
	beforeEach(() => {
		mocks.source.mockReset();
	});

	const card = (file: SessionArtifact, owner: Partial<WorkspaceSession> = {}, source_: { sourceHostId?: string; sourceKind?: "cloud" } = {}) => {
		mocks.source.mockReturnValue(source({ workspaces: [workspace(session({ artifactFiles: [file], ...owner }))] }));
		return renderWithQuery(<ArtifactLinkPreviewCard href={`ao://sessions/project-a/worker-367/artifacts/${file.path}`} {...source_} />);
	};

	it.each([
		["a page", { kind: "html", name: "chart.html", path: "chart.html" }, "snapshot", "Page"],
		["a video", { kind: "file", name: "demo.mp4", path: "demo.mp4" }, "snapshot", "Video"],
		["a document", {}, "excerpt", "Document"],
		["a table", { kind: "file", name: "sizes.csv", path: "sizes.csv" }, "excerpt", "Spreadsheet"],
	] as const)("draws %s the same on this computer, another machine and Cloud, and names where to read it", (_name, file, drawnBy, type) => {
		const places = [
			{ owner: {}, from: {}, place: "local" },
			{ owner: {}, from: { sourceHostId: "box-a" }, place: "box-a" },
			{ owner: { hostId: "box-a" }, from: { sourceHostId: "box-a" }, place: "box-a" },
			{ owner: { cloud: { orgId: "org" } }, from: { sourceKind: "cloud" as const }, place: "cloud" },
		];
		const texts = places.map(({ owner, from, place }) => {
			const view = card(artifact(file), owner, from);
			const picture = screen.getByTestId("picture");
			expect(picture).toHaveAttribute("data-drawn-by", drawnBy);
			expect(picture).toHaveAttribute("data-place", place);
			const text = view.container.textContent;
			view.unmount();
			return text;
		});
		expect(new Set(texts).size).toBe(1);
		expect(texts[0]).toContain(`${type} · Implement worker link previews`);
	});

	it("reads a file from the machine its session was found on, not the chat's own", () => {
		Object.assign(mocks, { local: [], remote: [{ ...workspace(session({ artifactFiles: [artifact()] })), hostId: "box-b" }], connected: ["box-b"], pending: [] });
		mocks.source.mockReturnValue(source());
		renderWithQuery(<ArtifactLinkPreviewCard href="ao://sessions/project-a/worker-367/artifacts/plans/plan.md" sourceHostId="box-a" />);
		expect(screen.getByTestId("picture")).toHaveAttribute("data-place", "box-b");
	});

	it("gives a file without a picture its size instead", () => {
		card(artifact({ kind: "file", name: "assets.zip", path: "assets.zip", size: 2048 }));
		expect(screen.queryByTestId("picture")).not.toBeInTheDocument();
		expect(screen.getByRole("status", { name: "Assets" })).toHaveTextContent(/Archive · 2(\.0)? KB/);
	});

	it("reports an artifact the session no longer lists", () => {
		mocks.source.mockReturnValue(source({ workspaces: [workspace(session({ artifactFiles: [] }))] }));

		renderWithQuery(<ArtifactLinkPreviewCard href="ao://sessions/project-a/worker-367/artifacts/gone.md" />);

		expect(screen.getByRole("status")).toHaveTextContent("Artifact unavailable");
		expect(screen.queryByTestId("picture")).not.toBeInTheDocument();
	});
});

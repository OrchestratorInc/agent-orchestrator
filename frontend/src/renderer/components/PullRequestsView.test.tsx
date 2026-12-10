import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestFacts, WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { noPRDetails } from "../lib/pr-display";
import { PullRequestsList, SessionPullRequestsList } from "./PullRequestsView";

type FakeQuery = { data?: unknown; isError: boolean; isLoading: boolean; refetch: ReturnType<typeof vi.fn> };
const query = (overrides: Partial<FakeQuery> = {}): FakeQuery => ({ isError: false, isLoading: false, refetch: vi.fn(), ...overrides });
const queries = vi.hoisted(() => ({ workspace: {} as FakeQuery, projects: {} as FakeQuery, sessions: {} as FakeQuery, shared: {} as FakeQuery }));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => queries.workspace,
	useCloudProjectsQuery: () => queries.projects,
	useCloudSessionsQuery: () => queries.sessions,
	useSharedCloudWorkspacesQuery: () => queries.shared,
}));
const cloudOrg = vi.hoisted(() => ({ ready: true, org: { id: "org-1" } as { id: string } | undefined, error: undefined as unknown, isLoading: false, refetch: vi.fn() }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => cloudOrg }));
const openSession = vi.hoisted(() => vi.fn());
vi.mock("../lib/navigate-to-session", () => ({ useNavigateToSession: () => openSession }));

const openPR: PullRequestFacts = {
	url: "https://github.com/o/r/pull/7",
	number: 7,
	state: "open",
	ci: "passing",
	review: "none",
	mergeability: "mergeable",
	reviewComments: false,
	updatedAt: "2026-12-01T00:00:00Z",
};
const workspaces = [{ id: "p1", name: "Project", path: "", sessions: [{ id: "s1", title: "Build it", prs: [openPR] } as WorkspaceSession] } as WorkspaceSummary];

describe("PullRequestsList", () => {
	beforeEach(() => {
		queries.workspace = query({ data: workspaces });
		queries.projects = query();
		queries.sessions = query();
		queries.shared = query();
		cloudOrg.ready = true;
		cloudOrg.org = { id: "org-1" };
		cloudOrg.error = undefined;
		cloudOrg.isLoading = false;
		cloudOrg.refetch = vi.fn();
	});

	it("lists PRs and opens the owning session", async () => {
		render(<PullRequestsList />);
		await userEvent.click(screen.getByText("Build it"));
		expect(openSession).toHaveBeenCalledWith("p1", "s1", expect.anything());
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("shows a Cloud failure with Retry and keeps local rows", async () => {
		queries.sessions = query({ isError: true });
		render(<PullRequestsList />);
		expect(screen.getByRole("alert")).toHaveTextContent("Could not load pull requests.");
		expect(screen.getByText("Build it")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(queries.sessions.refetch).toHaveBeenCalled();
		expect(queries.workspace.refetch).not.toHaveBeenCalled();
	});

	it("ignores a stale Cloud failure after signing out", async () => {
		queries.shared = query({ isError: true });
		cloudOrg.ready = false;
		cloudOrg.org = undefined;
		render(<PullRequestsList />);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("tab", { name: /Draft/ }));
		expect(screen.getByText("No draft pull requests.")).toBeInTheDocument();
	});

	it("shows a failed Cloud org lookup and shared-workspace failure while signed in, and retries both", async () => {
		cloudOrg.org = undefined;
		cloudOrg.error = new Error("org");
		queries.shared = query({ isError: true });
		render(<PullRequestsList />);
		expect(screen.getByRole("alert")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(cloudOrg.refetch).toHaveBeenCalled();
		expect(queries.shared.refetch).toHaveBeenCalled();
	});

	it("lists every state under All and filters by state", async () => {
		const merged = { ...openPR, url: "https://github.com/o/r/pull/8", number: 8, state: "merged" as const };
		queries.workspace = query({ data: [{ ...workspaces[0], sessions: [{ id: "s1", title: "Build it", prs: [openPR] } as WorkspaceSession, { id: "s2", title: "Ship it", prs: [merged] } as WorkspaceSession] }] });
		render(<PullRequestsList />);
		expect(screen.getByRole("tab", { name: /^All/ })).toHaveTextContent("2");
		const states = screen.getAllByTestId("pull-request-list-row").map((row) => row.querySelector("[data-pull-request-state-label]")?.textContent);
		expect(states.sort()).toEqual(["Merged", "Open"]);
		expect(screen.getByText("Build it")).toBeInTheDocument();
		expect(screen.getByText("Ship it")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("tab", { name: /Merged/ }));
		expect(screen.queryByText("Build it")).not.toBeInTheDocument();
		expect(screen.getByText("Ship it")).toBeInTheDocument();
	});

	it("draws Ruto only when there are no pull requests at all, not for an empty filter", async () => {
		const merged = { ...openPR, state: "merged" as const };
		queries.workspace = query({ data: [{ ...workspaces[0], sessions: [{ id: "s1", title: "Build it", prs: [merged] } as WorkspaceSession] }] });
		const { container, unmount } = render(<PullRequestsList />);
		await userEvent.click(screen.getByRole("tab", { name: /Open/ }));
		expect(container.querySelector("[data-pull-requests-empty]")).toBeInTheDocument();
		expect(container.querySelector("[data-ruto-scene]")).toBeNull();
		unmount();
		queries.workspace = query({ data: [] });
		const empty = render(<PullRequestsList />);
		expect(empty.container.querySelector('[data-ruto-scene="pullRequests"]')).not.toBeNull();
	});

	it("shows the error, not a tab's empty message, when a refresh fails", async () => {
		queries.workspace = query({ data: workspaces, isError: true });
		render(<PullRequestsList />);
		await userEvent.click(screen.getByRole("tab", { name: /Draft/ }));
		expect(screen.getByRole("alert")).toBeInTheDocument();
		expect(screen.queryByText("No draft pull requests.")).not.toBeInTheDocument();
	});

	it("keeps loading while signed-in Cloud lists load, instead of an empty tab", () => {
		queries.workspace = query({ data: [] });
		queries.sessions = query({ isLoading: true });
		render(<PullRequestsList />);
		expect(screen.getByRole("status")).toHaveTextContent("Loading pull requests");
		expect(screen.queryByText(/No pull requests yet/)).not.toBeInTheDocument();
	});

	it("lists only the session's PRs by their own titles, starting on a tab that has some, and opens one", async () => {
		const onOpen = vi.fn();
		const merged = { ...noPRDetails(), url: "https://github.com/o/r/pull/9", htmlUrl: "https://github.com/o/r/pull/9", number: 9, title: "Ship the list", state: "merged", provider: "github", repo: "o/r", author: "", sourceBranch: "", targetBranch: "", headSha: "", additions: 0, deletions: 0, changedFiles: 0, ci: { autoInjectCI: true, state: "passing", failingChecks: [], checks: [] }, review: { decision: "approved", hasUnresolvedHumanComments: false, unresolvedBy: [] }, mergeability: { state: "mergeable", reasons: [], prUrl: "https://github.com/o/r/pull/9", conflictFiles: [] }, updatedAt: "2026-12-02T00:00:00Z" } as SessionPRSummary;
		const session = { id: "s1", title: "Build it", workspaceId: "p1", workspaceName: "Project", prs: [] } as unknown as WorkspaceSession;
		render(<SessionPullRequestsList onOpen={onOpen} prs={[merged]} session={session} />);
		expect(screen.getAllByRole("tab")[0]).toHaveAccessibleName(/^All/);
		expect(screen.getByRole("tab", { name: /^All/ })).toHaveAttribute("aria-selected", "true");
		await userEvent.click(screen.getByText("Ship the list"));
		expect(onOpen).toHaveBeenCalledWith("https://github.com/o/r/pull/9");
		expect(screen.queryByText("Build it")).not.toBeInTheDocument();
	});
});

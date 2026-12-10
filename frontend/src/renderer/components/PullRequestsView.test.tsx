import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestFacts, WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { PullRequestsList } from "./PullRequestsView";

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
		expect(screen.queryByText(/No open pull requests/)).not.toBeInTheDocument();
	});

	it("tags the current session's PR even when a newer session owns the row", () => {
		const newer = { ...openPR, updatedAt: "2026-12-05T00:00:00Z" };
		queries.workspace = query({ data: [{ ...workspaces[0], sessions: [{ id: "s1", title: "Build it", prs: [openPR] } as WorkspaceSession, { id: "s2", title: "Review it", prs: [newer] } as WorkspaceSession] }] });
		render(<PullRequestsList compact currentSessionId="s1" />);
		expect(screen.getByText("Review it")).toBeInTheDocument();
		expect(screen.getByText("This session")).toBeInTheDocument();
	});

	it("tags the current session's PR", () => {
		render(<PullRequestsList compact currentSessionId="s1" />);
		expect(screen.getByText("This session")).toBeInTheDocument();
	});
});

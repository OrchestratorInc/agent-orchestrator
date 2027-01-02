import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as renderBare, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { noPRDetails } from "../lib/pr-display";
import { PullRequestsView, SessionPullRequestsList } from "./PullRequestsView";
import { TooltipProvider } from "./ui/tooltip";

const mocks = vi.hoisted(() => ({ navigate: vi.fn(), workspaces: [] as unknown[], remote: [] as unknown[], remoteHosts: [] as unknown[] }));
vi.mock("./NotificationCenter", () => ({ NotificationCenter: () => null }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({ ...(await importOriginal<typeof import("@tanstack/react-router")>()), useNavigate: () => mocks.navigate }));
vi.mock("../hooks/useSessionScmSummary", async (importOriginal) => ({ ...(await importOriginal<typeof import("../hooks/useSessionScmSummary")>()), useSessionScmSummary: () => ({ data: undefined, isLoading: false }) }));
vi.mock("../hooks/useWorkspaceQuery", async (importOriginal) => ({ ...(await importOriginal<typeof import("../hooks/useWorkspaceQuery")>()), useWorkspaceQuery: () => ({ data: mocks.workspaces }), useRemoteWorkspaces: () => ({ data: mocks.remote }) }));
vi.mock("../lib/shell-context", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/shell-context")>()), useShellMaybe: () => ({ remoteHosts: mocks.remoteHosts }) }));

const merged = { ...noPRDetails(), url: "https://github.com/o/r/pull/9", htmlUrl: "https://github.com/o/r/pull/9", number: 9, title: "Ship the list", state: "merged", provider: "github", repo: "o/r", author: "", sourceBranch: "", targetBranch: "", headSha: "", additions: 0, deletions: 0, changedFiles: 0, ci: { autoInjectCI: true, state: "passing", failingChecks: [], checks: [] }, review: { decision: "approved", hasUnresolvedHumanComments: false, unresolvedBy: [] }, mergeability: { state: "mergeable", reasons: [], prUrl: "https://github.com/o/r/pull/9", conflictFiles: [] }, updatedAt: "2026-12-02T00:00:00Z" } as SessionPRSummary;
const session = { id: "s1", title: "Build it", workspaceId: "p1", workspaceName: "Project", prs: [] } as unknown as WorkspaceSession;

function render(ui: ReactNode) {
	return renderBare(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
}

describe("SessionPullRequestsList", () => {
	it("lists only the session's PRs by their own titles, starting on a tab that has some, and opens one", async () => {
		const onOpen = vi.fn();
		render(<SessionPullRequestsList onOpen={onOpen} prs={[merged]} session={session} />);
		expect(screen.getAllByRole("tab")[0]).toHaveAccessibleName(/^All/);
		expect(screen.getByRole("tab", { name: /^All/ })).toHaveAttribute("aria-selected", "true");
		await userEvent.click(screen.getByText("Ship the list"));
		expect(onOpen).toHaveBeenCalledWith("https://github.com/o/r/pull/9");
		expect(screen.queryByText("Build it")).not.toBeInTheDocument();
	});

	it("draws Ruto only when the session has no pull requests, not for an empty filter", async () => {
		const { container, unmount } = render(<SessionPullRequestsList onOpen={vi.fn()} prs={[merged]} session={session} />);
		await userEvent.click(screen.getByRole("tab", { name: /Open/ }));
		expect(container.querySelector("[data-pull-requests-empty]")).toBeInTheDocument();
		expect(container.querySelector("[data-ruto-scene]")).toBeNull();
		unmount();
		const empty = render(<SessionPullRequestsList onOpen={vi.fn()} prs={[]} session={session} />);
		expect(empty.container.querySelector('[data-ruto-scene="pullRequests"]')).not.toBeNull();
		expect(screen.getByRole("heading", { name: "No pull requests yet" })).toBeInTheDocument();
	});
});

describe("PullRequestsView", () => {
	it("lists pull requests from every project, searches and filters them by project, and opens the session that owns one", async () => {
		const facts = (number: number) => ({ url: `https://github.com/o/r/pull/${number}`, number, state: "open", ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: `2026-12-0${number}T00:00:00Z` });
		mocks.workspaces = [
			{ id: "p1", name: "Web", sessions: [{ id: "s1", title: "Fix login", prs: [facts(1)] }] },
			{ id: "p2", name: "API", sessions: [{ id: "s2", title: "Add route", prs: [facts(2)] }] },
		];
		render(<TooltipProvider><PullRequestsView /></TooltipProvider>);
		expect(screen.getByRole("heading", { level: 1, name: "Pull requests" })).toBeInTheDocument();
		expect(screen.getAllByTestId("pull-request-list-row").map((row) => row.textContent)).toEqual([expect.stringContaining("Add route"), expect.stringContaining("Fix login")]);
		expect(screen.getByText("Web")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Search pull requests" }));
		await userEvent.type(screen.getByRole("searchbox", { name: "Search pull requests" }), "api");
		expect(screen.getAllByTestId("pull-request-list-row").map((row) => row.textContent)).toEqual([expect.stringContaining("Add route")]);
		expect(screen.getByRole("tab", { name: /^All/ })).toHaveTextContent("1");
		await userEvent.type(screen.getByRole("searchbox", { name: "Search pull requests" }), "zzz");
		expect(screen.getByText("No pull requests match")).toBeInTheDocument();
		await userEvent.clear(screen.getByRole("searchbox", { name: "Search pull requests" }));
		await userEvent.click(screen.getByRole("button", { name: "Filter pull requests" }));
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "API" }));
		expect(screen.getAllByTestId("pull-request-list-row").map((row) => row.textContent)).toEqual([expect.stringContaining("Add route")]);
		await userEvent.click(screen.getByRole("button", { name: "Remove filter Project: API" }));
		expect(screen.getAllByTestId("pull-request-list-row")).toHaveLength(2);
		await userEvent.click(screen.getByText("Fix login"));
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "p1", sessionId: "s1" } });
	});

	it("includes remote machines' pull requests, names their host and opens them there", async () => {
		const facts = (number: number) => ({ url: `https://github.com/o/r/pull/${number}`, number, state: "open", ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: `2026-12-0${number}T00:00:00Z` });
		mocks.workspaces = [{ id: "p1", name: "Web", sessions: [{ id: "s1", title: "Fix login", prs: [facts(1)] }] }];
		mocks.remote = [{ id: "p1", name: "Web", hostId: "h1", sessions: [{ id: "s9", title: "Tune cache", hostId: "h1", prs: [facts(3)] }] }];
		mocks.remoteHosts = [{ hostId: "h1", label: "Mac mini" }];
		render(<TooltipProvider><PullRequestsView /></TooltipProvider>);
		expect(screen.getAllByTestId("pull-request-list-row")).toHaveLength(2);
		expect(screen.getByText("Web · Mac mini")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Filter pull requests" }));
		expect(await screen.findAllByRole("menuitemradio")).toHaveLength(3);
		await userEvent.keyboard("{Escape}");
		await userEvent.click(screen.getByText("Tune cache"));
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/host/$hostId/project/$projectId/session/$sessionId", params: { hostId: "h1", projectId: "p1", sessionId: "s9" } });
	});
});

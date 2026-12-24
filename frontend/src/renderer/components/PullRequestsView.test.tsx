import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { noPRDetails } from "../lib/pr-display";
import { SessionPullRequestsList } from "./PullRequestsView";

const merged = { ...noPRDetails(), url: "https://github.com/o/r/pull/9", htmlUrl: "https://github.com/o/r/pull/9", number: 9, title: "Ship the list", state: "merged", provider: "github", repo: "o/r", author: "", sourceBranch: "", targetBranch: "", headSha: "", additions: 0, deletions: 0, changedFiles: 0, ci: { autoInjectCI: true, state: "passing", failingChecks: [], checks: [] }, review: { decision: "approved", hasUnresolvedHumanComments: false, unresolvedBy: [] }, mergeability: { state: "mergeable", reasons: [], prUrl: "https://github.com/o/r/pull/9", conflictFiles: [] }, updatedAt: "2026-12-02T00:00:00Z" } as SessionPRSummary;
const session = { id: "s1", title: "Build it", workspaceId: "p1", workspaceName: "Project", prs: [] } as unknown as WorkspaceSession;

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

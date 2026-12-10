import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { noPRDetails } from "../lib/pr-display";
import { PRActionButton } from "./PRActions";

const cloudCp = vi.hoisted(() => ({ mergeSessionPullRequest: vi.fn(), changePullRequestState: vi.fn() }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: cloudCp, ready: true, baseUrl: "https://cloud.test" }) }));

const pr = (state: SessionPRSummary["state"]) => ({
	...noPRDetails(), url: "https://github.com/o/r/pull/7", number: 7, title: "Menus", state, provider: "github", repo: "o/r",
	author: "jo", sourceBranch: "menus", targetBranch: "main", headSha: "abc", additions: 1, deletions: 0, changedFiles: 1,
	ci: { state: "passing", failingChecks: [], checks: [], autoInjectCI: false }, updatedAt: "2026-12-01T00:00:00Z",
	review: { decision: "approved", hasUnresolvedHumanComments: false, unresolvedBy: [], resolvedBy: [], reviews: [] },
	mergeability: { state: "mergeable", blockers: [] },
}) as unknown as SessionPRSummary;

function renderButton(state: SessionPRSummary["state"]) {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<PRActionButton canMerge cloud={{ orgId: "org-1" } as never} pr={pr(state)} sessionId="s-1" />
		</QueryClientProvider>,
	);
}

describe("PRActionButton in AO Cloud", () => {
	it("merges with local AO's default method through the control plane", async () => {
		cloudCp.mergeSessionPullRequest.mockResolvedValue({ status: "merge_accepted" });
		renderButton("open");
		fireEvent.click(screen.getByRole("button", { name: "Squash and merge: PR #7" }));
		await waitFor(() => expect(cloudCp.mergeSessionPullRequest).toHaveBeenCalledWith("org-1", "s-1", 7, { prUrl: "https://github.com/o/r/pull/7", expectedHeadSha: "abc", method: "squash" }));
	});

	it("marks a draft ready for review as the person", async () => {
		cloudCp.changePullRequestState.mockResolvedValue({ ok: true });
		renderButton("draft");
		fireEvent.click(screen.getByRole("button", { name: "Ready for review" }));
		await waitFor(() => expect(cloudCp.changePullRequestState).toHaveBeenCalledWith("org-1", "s-1", 7, { prUrl: "https://github.com/o/r/pull/7", action: "ready" }));
	});
});

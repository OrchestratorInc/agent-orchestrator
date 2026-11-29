import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { sessionPRDisplaySummaries } from "../lib/pr-display";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { PRSummaryCard } from "./SessionInspector";

const client = vi.hoisted(() => ({
	mergePullRequest: vi.fn(),
	requestPullRequestMerge: vi.fn(),
	listProjectMergeRequests: vi.fn(),
	approveMergeRequest: vi.fn(),
	rejectMergeRequest: vi.fn(),
}));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client, baseUrl: "https://cp.test", ready: true }) }));
vi.mock("../hooks/useCloudSessionLive", () => ({ useCloudSessionLive: () => undefined }));

const prUrl = "https://github.com/upstream/repo/pull/7";
const session = {
	id: "s1", workspaceId: "project-1", workspaceName: "project", title: "Login", provider: "codex", kind: "worker",
	status: "working", updatedAt: "2026-10-26T00:00:00Z", cloud: { orgId: "org-1" },
	prs: [{ url: prUrl, number: 7, state: "open", ci: "passing", review: "approved", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-10-26T00:00:00Z" }],
} as unknown as WorkspaceSession;
const [summary] = sessionPRDisplaySummaries(session, undefined);

function renderCard(pr: SessionPRSummary, cloudOrgId: string | undefined = "org-1", queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
	return render(
		<QueryClientProvider client={queryClient}>
			<PRSummaryCard canOpenReviews={false} cloudOrgId={cloudOrgId} onOpenReviews={() => undefined} pr={pr} projectId="project-1" sessionId="s1" />
		</QueryClientProvider>,
	);
}

const ready: SessionPRSummary = { ...summary, headSha: "head-1", repo: "upstream/repo" };

describe.each([
	["classic card", { developerMode: false, prView: false }],
	["PR view card", { developerMode: true, prView: true }],
])("a Cloud pull request's merge control (%s)", (_name, uiState) => {
	beforeEach(() => {
		vi.clearAllMocks();
		useUiStore.setState(uiState);
		client.listProjectMergeRequests.mockResolvedValue({ mergeRequests: [] });
	});

	it("merges in AO when the person can write and AO can merge as them", () => {
		renderCard({ ...ready, mergeAccess: { permission: "write", via: "ao" } });
		expect(screen.getByRole("button", { name: "Merge PR #7" })).toBeTruthy();
		expect(screen.queryByText("Merge on GitHub")).toBeNull();
	});

	it("sends a person with write access to GitHub when AO can't merge there", () => {
		renderCard({ ...ready, mergeAccess: { permission: "write", via: "github" } });
		expect(screen.queryByRole("button", { name: "Merge PR #7" })).toBeNull();
		const link = screen.getByRole("link", { name: "Merge PR #7 on GitHub" });
		expect(link.getAttribute("href")).toBe(prUrl);
		expect(link.textContent).toContain("Merge on GitHub");
	});

	it("offers Merge on GitHub only once the PR is ready", () => {
		renderCard({ ...ready, ci: { ...ready.ci, state: "failing" }, mergeAccess: { permission: "write", via: "github" } });
		expect(screen.queryByRole("link", { name: "Merge PR #7 on GitHub" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Merge PR #7" })).toBeNull();
	});

	it("tells a person without write access a maintainer has to merge it, checks and reviews still shown", () => {
		renderCard({ ...ready, ci: { ...ready.ci, state: "failing" }, mergeAccess: { permission: "read", via: "none" } });
		expect(screen.queryByRole("button", { name: "Merge PR #7" })).toBeNull();
		// The note is its own line under the merge status; the action beside it is one button, as compact as Merge.
		expect(screen.getByTestId("pr-merge-maintainer").textContent).toBe("Waiting for a maintainer to merge");
		const open = screen.getByTestId("pr-merge-maintainer-open");
		expect(open.getAttribute("aria-label")).toBe("Open PR #7");
		expect(open.textContent).toContain("Open on GitHub");
		expect(open.getAttribute("href")).toBe(prUrl);
		expect(screen.getAllByText(/check/i).length).toBeGreaterThan(0);
	});

	it("keeps today's Merge when the permission is unknown but AO can merge, or the control plane doesn't say", () => {
		const { unmount } = renderCard({ ...ready, mergeAccess: { permission: "unknown", via: "ao" } });
		expect(screen.getByRole("button", { name: "Merge PR #7" })).toBeTruthy();
		unmount();
		renderCard(ready);
		expect(screen.getByRole("button", { name: "Merge PR #7" })).toBeTruthy();
	});

	// The control plane could not read the person's permission (no token of
	// theirs) on a repository AO can't write to: a Merge from AO would only be
	// refused, so the card sends them to GitHub, where their own rights decide.
	// GitHub refused the merge (the person lost write access since the card
	// was read): the control plane's reason shows, and the card reads the PR
	// again, which now says a maintainer has to merge it.
	it("shows the refusal and reads the PR again when the control plane refuses the merge", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		client.mergePullRequest.mockRejectedValue(new Error("You don't have write access to upstream/repo; a maintainer has to merge it."));
		renderCard({ ...ready, mergeAccess: { permission: "write", via: "ao" } }, "org-1", queryClient);
		fireEvent.click(screen.getByRole("button", { name: "Merge PR #7" }));
		// The classic card confirms first.
		const confirm = screen.queryByRole("button", { name: "Merge" });
		if (confirm) fireEvent.click(confirm);
		await waitFor(() => expect(screen.getByText("You don't have write access to upstream/repo; a maintainer has to merge it.")).toBeTruthy());
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-session-scm-summary", "https://cp.test", "org-1", "s1"] });
	});

	it("ignores mergeAccess on a local PR", () => {
		// No Cloud organization: a local session's card ("" since undefined
		// takes renderCard's default).
		renderCard({ ...ready, mergeAccess: { permission: "read", via: "none" } }, "");
		expect(screen.queryByTestId("pr-merge-maintainer")).toBeNull();
		expect(screen.queryByText("Merge on GitHub")).toBeNull();
	});

	it("shows no maintainer note on a merged PR", () => {
		renderCard({ ...ready, state: "merged", mergeAccess: { permission: "read", via: "none" } });
		expect(screen.queryByTestId("pr-merge-maintainer")).toBeNull();
		expect(screen.queryByTestId("pr-merge-maintainer-open")).toBeNull();
	});

	// The control plane sends via "github" both when AO's GitHub App isn't
	// installed and when the session's owner hasn't connected GitHub, and
	// doesn't say which, so the tooltip names both.
	it("explains Merge on GitHub in words true whether the App is missing or the owner hasn't connected GitHub", () => {
		renderCard({ ...ready, mergeAccess: { permission: "write", via: "github" } });
		const title = screen.getByRole("link", { name: "Merge PR #7 on GitHub" }).getAttribute("title");
		expect(title).toBe("AO can't merge on upstream/repo (its GitHub App isn't installed there, or the session's owner hasn't connected GitHub), so merge this PR on GitHub.");
	});

	it("says a ready PR only a maintainer can merge is ready for a maintainer, not ready to merge", () => {
		renderCard({ ...ready, mergeAccess: { permission: "read", via: "none" } });
		expect(screen.queryByText("Ready to merge")).toBeNull();
		expect(screen.getByText("Ready for a maintainer")).toBeTruthy();
		expect(screen.getByTestId("pr-merge-maintainer").textContent).toBe("Waiting for a maintainer to merge");
	});

	it("keeps Ready to merge when the person can merge, in AO or on GitHub", () => {
		const { unmount } = renderCard({ ...ready, mergeAccess: { permission: "write", via: "ao" } });
		expect(screen.getByText("Ready to merge")).toBeTruthy();
		unmount();
		renderCard({ ...ready, mergeAccess: { permission: "write", via: "github" } });
		expect(screen.getByText("Ready to merge")).toBeTruthy();
		expect(screen.queryByText("Ready for a maintainer")).toBeNull();
	});

	it("sends an unknown permission to GitHub when AO can't merge there", () => {
		renderCard({ ...ready, mergeAccess: { permission: "unknown", via: "github" } });
		expect(screen.queryByRole("button", { name: "Merge PR #7" })).toBeNull();
		expect(screen.getByRole("link", { name: /merge.*on github/i }).getAttribute("href")).toBe(prUrl);
		expect(client.mergePullRequest).not.toHaveBeenCalled();
	});
});

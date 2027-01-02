import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { noPRDetails } from "../lib/pr-display";
import type { WorkspaceSession } from "../types/workspace";
import { TooltipProvider } from "./ui/tooltip";
import { PRTabPane } from "./PRTabPane";

const cloudCp = vi.hoisted(() => ({ getPullRequestDetails: vi.fn(), getGitHubUser: vi.fn(async () => ({ login: "me" })) }));
const summary = vi.hoisted(() => ({ prs: [] as unknown[] }));
const offering = vi.hoisted(() => ({ features: ["pull-request-actions"] as string[] }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: cloudCp, ready: true, baseUrl: "https://cloud.test", userId: "u-1" }) }));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: offering.features, source: "server" }) }));
vi.mock("../hooks/useSessionScmSummary", async (actual) => ({
	...(await actual<typeof import("../hooks/useSessionScmSummary")>()),
	useSessionScmSummary: () => ({ data: { prs: summary.prs, linkedPrs: [] } }),
}));

const url = "https://github.com/acme/app/pull/7";
const cloudPR = (overrides: Partial<SessionPRSummary> = {}) => ({
	...noPRDetails(), url, htmlUrl: url, number: 7, title: "Menus", state: "open", provider: "github", repo: "acme/app",
	author: "ada", sourceBranch: "menus", targetBranch: "main", headSha: "abc", additions: 1, deletions: 0, changedFiles: 1,
	ci: { autoInjectCI: false, state: "passing", failingChecks: [], checks: [] }, updatedAt: "2026-12-01T00:00:00Z",
	review: { decision: "approved", hasUnresolvedHumanComments: false, unresolvedBy: [] },
	mergeability: { state: "mergeable", reasons: [], prUrl: url, conflictFiles: [] },
	...overrides,
}) as unknown as SessionPRSummary;

const session = (cloud: WorkspaceSession["cloud"]) => ({
	id: "s-1", workspaceId: "p-1", workspaceName: "acme", title: "Menus", provider: "claude-code", kind: "worker",
	status: "pr_open", updatedAt: "2026-12-01T00:00:00Z", prs: [{ url, number: 7, state: "open" }], cloud,
}) as unknown as WorkspaceSession;

function renderTab(cloud: WorkspaceSession["cloud"], onViewInDiff?: (target: { line?: number; path: string }) => void) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const ui = () => (
		<QueryClientProvider client={client}>
			<TooltipProvider><PRTabPane onViewInDiff={onViewInDiff} session={session(cloud)} url={url} /></TooltipProvider>
		</QueryClientProvider>
	);
	const view = render(ui());
	return { ...within(screen.getByTestId("pr-tab-pane")), refresh: () => view.rerender(ui()) };
}

describe("PRTabPane for an AO Cloud PR", () => {
	beforeEach(() => {
		offering.features = ["pull-request-actions"];
		summary.prs = [cloudPR()];
		cloudCp.getPullRequestDetails.mockReset().mockResolvedValue({
			description: "Clamps the menu.", descriptionTruncated: false, labels: [], requestedReviewers: [{ login: "grace" }],
			commits: [], commitCount: 1, conversation: [], checks: [], threads: [], detailsObservedAt: "2026-12-01T00:00:01Z",
		});
	});

	const threadDetails = {
		description: "Clamps the menu.", descriptionTruncated: false, labels: [], requestedReviewers: [], commits: [], commitCount: 1, conversation: [], checks: [],
		threads: [{ id: "t-1", path: "src/menu.tsx", line: 12, resolved: false, outdated: false, comments: [{ id: "c-1", author: "grace", body: "Clamp on resize?", createdAt: "2026-12-01T00:00:00Z", url: `${url}#discussion_r1` }] }],
		detailsObservedAt: "2026-12-01T00:00:01Z",
	};

	it.each(["summary", "comments"])("keeps the %s mounted during a same-head check refresh", async (tab) => {
		const next = Promise.withResolvers<unknown>();
		cloudCp.getPullRequestDetails.mockResolvedValueOnce(threadDetails).mockReturnValueOnce(next.promise);
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		await pane.findByText("Clamps the menu.");
		if (tab === "comments") {
			await userEvent.click(pane.getByRole("tab", { name: /Comments/ }));
			const thread = within(await pane.findByRole("article", { name: "src/menu.tsx:12" }));
			await userEvent.click(thread.getByRole("button", { name: /Reply/ }));
			await userEvent.type(thread.getByRole("textbox"), "Keep this draft");
		}
		const at = "2026-12-01T00:00:10Z";
		summary.prs = [cloudPR({ updatedAt: at, observedAt: at, ciObservedAt: at, reviewObservedAt: at })];
		pane.refresh();
		await waitFor(() => expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(2));
		if (tab === "summary") {
			expect.soft(pane.queryByText("Clamps the menu.")).toBeInTheDocument();
			expect(pane.queryByText("No checks reported")).toBeNull();
			expect.soft(pane.queryByRole("button", { name: /Squash and merge/ })).toBeInTheDocument();
		}
		await act(async () => next.resolve({ ...threadDetails, description: "Updated body", detailsObservedAt: "2026-12-01T00:00:11Z" }));
		if (tab === "comments") {
			const back = within(await pane.findByRole("article", { name: "src/menu.tsx:12" }));
			expect(back.queryByRole("textbox")).toHaveValue("Keep this draft");
		} else {
			expect(await pane.findByText("Updated body")).toBeVisible();
		}
	});

	it("recovers from one 502 without manual Retry", async () => {
		cloudCp.getPullRequestDetails.mockRejectedValueOnce(new CloudCpError("bad gateway", { status: 502 }));
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		expect(await pane.findByText("Clamps the menu.")).toBeVisible();
		expect(pane.getByRole("button", { name: /Squash and merge/ })).toBeInTheDocument();
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(2);
	});

	it("reads the PR's details from the control plane and offers local's writes", async () => {
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		expect(await pane.findByText("Clamps the menu.")).toBeInTheDocument();
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledWith("org-1", "s-1", 7, url, expect.objectContaining({ allowPartial: true }));
		expect(pane.getByRole("button", { name: /Squash and merge/ })).toBeInTheDocument();
		// The state pill opens local's state menu.
		expect(pane.getByTestId("pr-state").tagName).toBe("BUTTON");
	});

	it("shows one GitHub limit, honors Retry-After on click, then retries once manually", async () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
		try {
			cloudCp.getPullRequestDetails.mockRejectedValueOnce(new CloudCpError("upstream", {
				status: 429, code: "github_rate_limited", retryAfterMs: 60_000,
			}));
			const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
			const retry = await pane.findByRole("button", { name: "Retry" });
			expect(pane.getByRole("alert")).toHaveTextContent(/GitHub.*limit.*after/);
			expect(pane.getByRole("link", { name: "Open on GitHub" })).toHaveAttribute("href", url);
			expect(pane.queryByText("Couldn't load this PR's details.")).toBeNull();
			expect(pane.queryByText("Ready to merge")).toBeNull();
			await userEvent.click(retry);
			expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(1);
			now.mockReturnValue(Date.now() + 60_001);
			await userEvent.click(retry);
			expect(await pane.findByText("Clamps the menu.")).toBeVisible();
			expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(2);
			expect(pane.queryByRole("alert")).toBeNull();
		} finally {
			now.mockRestore();
		}
	});

	it("does not attribute other failures to GitHub or repeat the error in each section", async () => {
		cloudCp.getPullRequestDetails.mockRejectedValue(new CloudCpError("private message", { status: 429, code: "rate_limited" }));
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		expect(await pane.findByRole("alert")).toHaveTextContent("Couldn't load this PR's details.");
		expect(pane.getAllByText("Couldn't load this PR's details.")).toHaveLength(1);
		expect(pane.queryByText(/private message|API limit/)).toBeNull();
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(1);
	});

	it("shows the live head and available checks without claiming missing reviews are empty or ready to merge", async () => {
		const tracked = cloudPR();
		summary.prs = [{ ...tracked, mergeability: { ...tracked.mergeability, state: "conflicting" } }];
		const observedAt = "2026-12-01T00:01:00Z";
		cloudCp.getPullRequestDetails.mockResolvedValue({
			summary: {
				...tracked, repository: tracked.repo, headSha: "def", title: "Fixed menus", additions: 20,
				mergeability: { ...tracked.mergeability, pullRequestUrl: url }, observedAt, ciObservedAt: observedAt, reviewObservedAt: observedAt,
				mergeAccess: { permission: "unknown", via: "none" },
			},
			description: "Recovered body", checks: [{ name: "lint", status: "passed" }], detailsObservedAt: observedAt,
			requestedReviewers: [{ login: "grace" }], commitCount: 3, threads: [], conversation: [], commits: [], labels: [],
			unavailableSections: ["threads", "reviews", "commits", "conversation"],
		});
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		expect(await pane.findByText("Recovered body")).toBeVisible();
		expect(pane.getByRole("heading", { name: "Fixed menus" })).toBeVisible();
		expect(pane.getByText("+20")).toBeVisible();
		expect(pane.getByText("3 commits")).toBeVisible();
		expect(pane.getByText("grace")).toBeVisible();
		expect(pane.getByRole("progressbar", { name: "Checks" })).toHaveAttribute("aria-valuenow", "1");
		expect(pane.queryByText(/Merge conflict|Ready to merge/)).toBeNull();
		expect(pane.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
		await userEvent.click(pane.getByRole("tab", { name: /Comments/ }));
		expect(pane.queryByText("No comments yet.")).toBeNull();
		expect(pane.getByRole("alert")).toHaveTextContent(/reviews/i);
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(1);
	});

	it("keeps a denial over cached write access when only labels are missing and Retry omits access", async () => {
		const tracked = cloudPR({ mergeAccess: { permission: "write", via: "ao" } });
		summary.prs = [tracked];
		const at = "2026-12-01T00:01:00Z";
		const live = {
			...tracked, repository: tracked.repo, observedAt: at, ciObservedAt: at, reviewObservedAt: at,
			mergeability: { ...tracked.mergeability, pullRequestUrl: url },
		};
		const response = {
			description: "Recovered body", labels: [], requestedReviewers: [{ login: "grace" }], checks: [{ name: "build", status: "passed" }],
			threads: [], commits: [], conversation: [], detailsObservedAt: at,
		};
		cloudCp.getPullRequestDetails.mockResolvedValueOnce({
			...response, summary: { ...live, mergeAccess: { permission: "unknown", via: "none" } }, unavailableSections: ["labels"],
		}).mockResolvedValueOnce({
			...response, description: "Updated body", summary: { ...live, mergeAccess: undefined },
			detailsObservedAt: "2026-12-01T00:02:00Z",
		});
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		expect(await pane.findByRole("alert")).toHaveTextContent("(Labels)");
		expect(pane.getByText("grace")).toBeVisible();
		expect(pane.getByRole("progressbar", { name: "Checks" })).toBeVisible();
		expect(pane.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
		await userEvent.click(pane.getByRole("button", { name: "Retry" }));
		expect(await pane.findByText("Updated body")).toBeVisible();
		expect(pane.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
		expect(pane.queryByRole("link", { name: /Merge PR/ })).toBeNull();
		expect(pane.getAllByText("Open on GitHub")).toHaveLength(1);
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(2);
	});

	it("keeps checks, comments and submitted reviews when requested reviewers are missing", async () => {
		summary.prs = [cloudPR({ review: { ...cloudPR().review, reviews: [{ reviewerId: "sam", verdict: "approved", autoInjectReview: false, submittedAt: "2026-12-01T00:00:00Z" }] } })];
		cloudCp.getPullRequestDetails.mockResolvedValue({
			description: "Recovered body", checks: [{ name: "build", status: "passed" }], requestedReviewers: [{ login: "outdated" }], threads: [], commits: [], labels: [],
			conversation: [{ id: "c1", author: "grace", body: "Please test resizing.", createdAt: "2026-12-01T00:00:00Z" }],
			detailsObservedAt: "2026-12-01T00:01:00Z", unavailableSections: ["checks", "requestedReviewers", "threads"],
		});
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		expect(await pane.findByText("build")).toBeVisible();
		expect(pane.getByText("sam")).toBeVisible();
		expect(pane.queryByText("outdated")).toBeNull();
		expect(pane.getByRole("alert")).toHaveTextContent(/reviewers/i);
		expect(pane.queryByText(/No reviewers|Ready to merge/)).toBeNull();
		expect(pane.queryByRole("progressbar", { name: "Checks" })).toBeNull();
		await userEvent.click(pane.getByRole("tab", { name: "Comments" }));
		expect(await pane.findByText("Please test resizing.")).toBeVisible();
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(1);
	});

	it("does not settle incomplete checks into no checks or enable merge", async () => {
		summary.prs = [cloudPR({ ci: { ...cloudPR().ci, state: "unknown" } })];
		cloudCp.getPullRequestDetails.mockResolvedValue({
			description: "Recovered body", checks: [], requestedReviewers: [], threads: [], commits: [], conversation: [], labels: [],
			detailsObservedAt: "2026-12-01T00:01:00Z", unavailableSections: ["checks", "requestedReviewers"],
		});
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		expect(await pane.findByText("Recovered body")).toBeVisible();
		expect(pane.queryByText(/No checks reported|No reviewers|Ready to merge/)).toBeNull();
		expect(pane.getByRole("alert")).toHaveTextContent(/checks/i);
		expect(pane.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
	});

	// An older control plane: the tab shows the PR's status, as it did before.
	it("reads no details and offers no writes where the control plane does not serve them", async () => {
		offering.features = [];
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		expect((await pane.findAllByText("Not available for this pull request yet.")).length).toBeGreaterThan(0);
		expect(cloudCp.getPullRequestDetails).not.toHaveBeenCalled();
		expect(pane.queryByRole("button", { name: /merge/i })).not.toBeInTheDocument();
		expect(pane.getByTestId("pr-state").tagName).toBe("SPAN");
	});

	// As the inspector card: a guest reads, and asks the owner to merge from the card.
	it("offers a guest no writes", async () => {
		const pane = renderTab({ orgId: "org-1", shared: true } as WorkspaceSession["cloud"]);
		expect(await pane.findByText("Clamps the menu.")).toBeInTheDocument();
		expect(pane.queryByRole("button", { name: /merge/i })).not.toBeInTheDocument();
		expect(pane.getByTestId("pr-state").tagName).toBe("SPAN");
	});

	// mergeAccess says a merge from AO cannot work: the tab says where to merge, as the card does.
	it("sends a merge AO cannot make to GitHub", async () => {
		summary.prs = [cloudPR({ mergeAccess: { permission: "write", via: "github" } } as Partial<SessionPRSummary>)];
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		await waitFor(() => expect(pane.queryByRole("button", { name: /Squash and merge/ })).not.toBeInTheDocument());
		expect(pane.getByRole("link", { name: "Merge PR #7 on GitHub" })).toBeInTheDocument();
	});

	// A clean Cloud worktree has no diff of its own: a thread opens on the PR's.
	it("opens a thread's file on the PR's diff", async () => {
		cloudCp.getPullRequestDetails.mockResolvedValue(threadDetails);
		const onViewInDiff = vi.fn();
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"], onViewInDiff);
		await userEvent.click(pane.getByRole("tab", { name: /Comments/ }));
		const thread = await pane.findByRole("article", { name: "src/menu.tsx:12" });
		await userEvent.click(within(thread).getByRole("button", { name: "Actions for src/menu.tsx:12" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "View in diff" }));
		expect(onViewInDiff).toHaveBeenCalledWith(expect.objectContaining({
			path: "src/menu.tsx", line: 12,
			source: expect.objectContaining({ kind: "snapshot", view: { prNumber: 7, sourceUrl: url, expectedTipSha: "abc" } }),
		}));
	});
});

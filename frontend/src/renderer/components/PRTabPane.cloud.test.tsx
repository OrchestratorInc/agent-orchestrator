import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { noPRDetails } from "../lib/pr-display";
import type { WorkspaceSession } from "../types/workspace";
import { TooltipProvider } from "./ui/tooltip";
import { PRTabPane } from "./PRTabPane";

const cloudCp = vi.hoisted(() => ({ getPullRequestDetails: vi.fn() }));
const summary = vi.hoisted(() => ({ prs: [] as unknown[] }));
const offering = vi.hoisted(() => ({ features: ["pull-request-actions"] as string[] }));
vi.mock("../lib/pr-view", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/pr-view")>()),
	usePRViewEnabled: () => true,
}));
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
	render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<TooltipProvider><PRTabPane onViewInDiff={onViewInDiff} session={session(cloud)} url={url} /></TooltipProvider>
		</QueryClientProvider>,
	);
	return within(screen.getByTestId("pr-tab-pane"));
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

	it("reads the PR's details from the control plane and offers local's writes", async () => {
		const pane = renderTab({ orgId: "org-1" } as WorkspaceSession["cloud"]);
		expect(await pane.findByText("Clamps the menu.")).toBeInTheDocument();
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledWith("org-1", "s-1", 7, url);
		expect(pane.getByRole("button", { name: /Squash and merge/ })).toBeInTheDocument();
		expect(pane.queryByRole("button", { name: "Edit title" })).not.toBeInTheDocument();
		expect(pane.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
		// The state pill opens local's state menu.
		expect(pane.getByTestId("pr-state").tagName).toBe("BUTTON");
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
		cloudCp.getPullRequestDetails.mockResolvedValue({
			description: "Clamps the menu.", descriptionTruncated: false, labels: [], requestedReviewers: [], commits: [], commitCount: 1, conversation: [], checks: [],
			threads: [{ id: "t-1", path: "src/menu.tsx", line: 12, resolved: false, outdated: false, comments: [{ id: "c-1", author: "grace", body: "Clamp on resize?", createdAt: "2026-12-01T00:00:00Z", url: `${url}#discussion_r1` }] }],
			detailsObservedAt: "2026-12-01T00:00:01Z",
		});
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

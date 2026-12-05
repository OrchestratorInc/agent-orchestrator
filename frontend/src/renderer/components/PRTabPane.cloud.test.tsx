import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { prStackQueryKey } from "../hooks/usePRStack";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpPullRequestSummary } from "../lib/cloud-cp";
import { cloudPRSummaryToSessionPRSummary, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import type { WorkspaceSession } from "../types/workspace";
import { TooltipProvider } from "./ui/tooltip";
import { PRTabPane } from "./PRTabPane";

const BASE_URL = "https://cloud.example.test";

const { cloudMock, offering, openExternalMock } = vi.hoisted(() => ({
	cloudMock: {
		// Pending: the test seeds what the control plane listed.
		listSessionPullRequests: vi.fn(() => new Promise(() => {})),
		listProjectMergeRequests: vi.fn(async () => ({ mergeRequests: [] })),
		mergePullRequest: vi.fn(async () => ({ status: "merged" })),
		requestPullRequestMerge: vi.fn(),
		getPullRequestDetails: vi.fn(),
		changePullRequestState: vi.fn(async () => ({ status: "accepted" })),
	},
	// The control plane's offering.features: none, as an older control plane sends, unless a test says.
	offering: { features: [] as string[] },
	openExternalMock: vi.fn(async () => undefined),
}));

vi.mock("../lib/cloud-cp/renderer-client", () => ({
	createRendererCloudCpClient: () => cloudMock,
	cloudCpFetch: vi.fn(),
}));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: cloudMock, ready: true, baseUrl: BASE_URL, userId: "user-1" }),
}));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => offering }));
vi.mock("../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { cloudControlPlaneUrl: BASE_URL } }),
}));
vi.mock("../hooks/useCloudSessionEvents", () => ({ useCloudSessionEventListener: () => undefined }));
vi.mock("../hooks/useCloudSessionLive", () => ({ useCloudSessionLive: () => undefined }));
vi.mock("../lib/preview-mode", () => ({ usesPreviewWorkspaceData: false }));
vi.mock("../lib/external-link-policy", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/external-link-policy")>(),
	openLinkInSystemBrowser: openExternalMock,
}));

const PR_URL = "https://github.com/acme/agent-orchestrator/pull/7";

/** A pull request as the control plane lists it. */
function cloudPR(overrides: Partial<CloudCpPullRequestSummary> = {}): CloudCpPullRequestSummary {
	return {
		url: PR_URL,
		htmlUrl: PR_URL,
		number: 7,
		title: "Bring the PR view to Cloud",
		state: "open",
		provider: "github",
		repository: "acme/agent-orchestrator",
		author: "ada",
		sourceBranch: "feat/cloud-pr",
		targetBranch: "main",
		headSha: "head-7",
		additions: 4,
		deletions: 1,
		changedFiles: 2,
		ci: { state: "passing", failingChecks: [], checks: [] },
		review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [], resolvedBy: [], reviews: [] },
		mergeability: { state: "mergeable", reasons: [], pullRequestUrl: PR_URL, conflictFiles: [] },
		mergeAccess: { permission: "write", via: "ao" },
		createdAt: "2026-12-04T08:00:00Z",
		updatedAt: "2026-12-04T10:00:00Z",
		observedAt: "2026-12-04T10:00:00Z",
		ciObservedAt: "2026-12-04T10:00:00Z",
		reviewObservedAt: "2026-12-04T10:00:00Z",
		...overrides,
	};
}

const check = (name: string, status: NonNullable<CloudCpPullRequestSummary["ci"]["checks"]>[number]["status"]) => ({ name, status, conclusion: "", url: `https://github.com/acme/agent-orchestrator/runs/${name}` });

function cloudSession(overrides: Partial<NonNullable<WorkspaceSession["cloud"]>> = {}): WorkspaceSession {
	return {
		id: "sess-1",
		workspaceId: "proj-1",
		workspaceName: "agent-orchestrator",
		title: "do the thing",
		provider: "claude-code",
		kind: "worker",
		branch: "feat/cloud-pr",
		status: "review_pending",
		updatedAt: "2026-12-04T10:00:00Z",
		autoInjectReview: true,
		autoInjectCI: true,
		prs: [{ url: PR_URL, number: 7, state: "open", ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-12-04T10:00:00Z" }],
		cloud: { orgId: "org-1", ...overrides } as WorkspaceSession["cloud"],
	};
}

function renderCloudPR(pr: CloudCpPullRequestSummary, session = cloudSession(), seed?: (client: QueryClient) => void) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	seed?.(client);
	const summary: SessionPRSummary = cloudPRSummaryToSessionPRSummary(pr, true);
	client.setQueryData(["cloud-session-scm-summary", BASE_URL, "org-1", "sess-1"], { prs: [summary], linkedPrs: [] });
	render(
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<PRTabPane session={session} url={PR_URL} variant="sidebar" />
			</TooltipProvider>
		</QueryClientProvider>,
	);
	return within(screen.getByTestId("pr-tab-pane"));
}

beforeEach(() => {
	cloudMock.listSessionPullRequests.mockReset().mockImplementation(() => new Promise(() => {}));
	cloudMock.mergePullRequest.mockClear();
	cloudMock.requestPullRequestMerge.mockReset().mockResolvedValue({ mergeRequest: {} });
	cloudMock.getPullRequestDetails.mockReset().mockImplementation(() => new Promise(() => {}));
	cloudMock.changePullRequestState.mockClear();
	offering.features = [];
	openExternalMock.mockClear();
});
afterEach(() => vi.clearAllTimers());

describe("a Cloud PR's view", () => {
	it("shows the local PR view's card: state, repository and number, Open on GitHub, title, author, age and branches", () => {
		const pane = renderCloudPR(cloudPR());
		// A Cloud PR's state changes on GitHub, so its pill is only a label.
		expect(pane.getByTestId("pr-state")).toHaveTextContent("Open");
		expect(pane.getByTestId("pr-state").tagName).toBe("SPAN");
		expect(pane.queryByRole("button", { name: /Change the state of PR #7/ })).not.toBeInTheDocument();
		expect(pane.getByText("agent-orchestrator #7")).toBeInTheDocument();
		expect(pane.getByRole("link", { name: "Open on GitHub" })).toHaveAttribute("href", PR_URL);
		expect(pane.getByRole("heading", { name: "Bring the PR view to Cloud" })).toBeInTheDocument();
		expect(pane.getByText("ada")).toBeInTheDocument();
		expect(pane.getByTitle("2026-12-04T08:00:00Z")).toBeInTheDocument();
		expect(pane.getByText("feat/cloud-pr")).toBeInTheDocument();
		expect(pane.getByText("main")).toBeInTheDocument();
	});

	it.each([
		["draft", "Draft"],
		["merged", "Merged"],
		["closed", "Closed"],
	] as const)("labels a %s PR, and only an open or draft one has an action button", (state, label) => {
		const pane = renderCloudPR(cloudPR({ state }));
		expect(pane.getByTestId("pr-state")).toHaveTextContent(label);
		if (state === "draft") {
			// Not ready to merge: Merge stays, greyed out with the reason.
			expect(pane.getByRole("button", { name: "Merge PR #7" })).toBeDisabled();
			expect(pane.getByRole("button", { name: "Merge PR #7" })).toHaveAttribute("title", "Mark it ready for review to merge.");
		} else {
			expect(pane.queryByTestId("pr-action-button")).not.toBeInTheDocument();
		}
	});

	it("offers the Open on GitHub link's menu: the Orchestrator Browser, the external browser, and Copy link", async () => {
		const pane = renderCloudPR(cloudPR());
		fireEvent.contextMenu(pane.getByRole("link", { name: "Open on GitHub" }));
		expect(await screen.findByRole("menuitem", { name: "Open in Orchestrator Browser" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Open in external browser" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeInTheDocument();
	});

	it("lists reviewers with their verdict", () => {
		const pane = renderCloudPR(cloudPR({
			review: {
				decision: "approved",
				hasUnresolvedHumanComments: false,
				unresolvedBy: [],
				resolvedBy: [],
				reviews: [{ reviewerId: "coderabbitai", verdict: "approved", submittedAt: "2026-12-04T09:00:00Z", isBot: true, autoInjectReview: false }],
			},
		}));
		const reviewers = within(pane.getByRole("list", { name: "Reviewers" }));
		expect(reviewers.getByText("coderabbitai")).toBeInTheDocument();
		expect(reviewers.getByText("Approved")).toBeInTheDocument();
	});

	it("says there are no reviewers once the PR is listed, without waiting for local details", () => {
		const pane = renderCloudPR(cloudPR());
		expect(pane.getByText("No reviewers")).toBeInTheDocument();
		expect(pane.queryByTestId("pr-tab-side-loading")).not.toBeInTheDocument();
	});

	it("shows every check with its passed count, failures first, the rest behind +N more, and the failing summary", async () => {
		const checks = [
			check("frontend / renderer-smoke (1)", "failed"),
			check("go / storage-race", "in_progress"),
			...Array.from({ length: 8 }, (_, index) => check(`passing ${index + 1}`, "passed")),
			check("docs", "skipped"),
		];
		const pane = renderCloudPR(cloudPR({
			ci: { state: "failing", failingChecks: [{ name: "frontend / renderer-smoke (1)", status: "failed", conclusion: "failure" }], checks },
			mergeability: { state: "blocked", reasons: [], pullRequestUrl: PR_URL, conflictFiles: [] },
		}));
		// Skipped checks don't count: 8 of the 10 deciding ones passed.
		expect(pane.getByRole("img", { name: "8 of 10 passed" })).toHaveTextContent("8/10");
		const list = within(pane.getByRole("list", { name: "Checks" }));
		const rows = list.getAllByRole("listitem");
		expect(rows[0]).toHaveTextContent("frontend / renderer-smoke (1)");
		expect(rows[1]).toHaveTextContent("go / storage-race");
		// Six named, then the other five shown in place, as on a local PR.
		expect(rows).toHaveLength(6);
		await userEvent.click(pane.getByRole("button", { name: "+5 more" }));
		expect(list.getAllByRole("listitem")).toHaveLength(11);
		expect(pane.getByText("1 check failing")).toBeInTheDocument();
	});

	it("says a PR has no checks when the control plane lists none", () => {
		const pane = renderCloudPR(cloudPR());
		expect(pane.getByText("No checks reported")).toBeInTheDocument();
	});

	it("hides the stack and its New task on this PR, which Cloud can't start", () => {
		const pane = renderCloudPR(cloudPR());
		expect(pane.queryByText("New task on this PR")).not.toBeInTheDocument();
		expect(pane.queryByText("Stack")).not.toBeInTheDocument();
	});

	it("leaves out the description and comments tabs, which Cloud doesn't send", () => {
		const pane = renderCloudPR(cloudPR());
		expect(pane.queryByRole("tab", { name: /Summary/ })).not.toBeInTheDocument();
		expect(pane.queryByRole("tab", { name: /Comments/ })).not.toBeInTheDocument();
	});

	describe("an older control plane, which lists only the failing checks", () => {
		const older = (overrides: Partial<CloudCpPullRequestSummary> = {}) => {
			const pr = cloudPR(overrides);
			const { checks: _checks, ...ci } = pr.ci;
			return { ...pr, ci: { ...ci, ...overrides.ci, checks: undefined } };
		};

		it("names the failing checks without a passed count", () => {
			const pane = renderCloudPR(older({
				ci: { state: "failing", failingChecks: [{ name: "unit", status: "failed", conclusion: "failure" }] },
				mergeability: { state: "blocked", reasons: [], pullRequestUrl: PR_URL, conflictFiles: [] },
			}));
			expect(within(pane.getByRole("list", { name: "Checks" })).getByText("unit")).toBeInTheDocument();
			expect(pane.queryByRole("img", { name: /passed/ })).not.toBeInTheDocument();
		});

		it("says the checks pass when none failed", () => {
			const pane = renderCloudPR(older());
			expect(pane.getByText("Checks passing")).toBeInTheDocument();
			expect(pane.queryByText("No checks reported")).not.toBeInTheDocument();
		});

		it("says the checks are unknown, rather than loading, when it read no CI state", () => {
			const pane = renderCloudPR(older({ ci: { state: "unknown", failingChecks: [] } }));
			expect(pane.getByText("Checks unknown")).toBeInTheDocument();
			expect(pane.queryByTestId("pr-tab-side-loading")).not.toBeInTheDocument();
		});
	});

	it("says checks are unavailable only after a read that came back incomplete", () => {
		const pane = renderCloudPR(cloudPR({
			ci: { state: "unknown", failingChecks: [], checks: [] },
			mergeability: { state: "mergeable", reasons: ["github_checks_unavailable"], pullRequestUrl: PR_URL, conflictFiles: [] },
		}));
		expect(pane.getByText("Checks unavailable")).toBeInTheDocument();
	});

	// GitHub calls an empty rollup unknown: a PR in a repository with no CI.
	it("says a PR the control plane read with no checks has none, though its CI state is unknown", () => {
		const pane = renderCloudPR(cloudPR({ ci: { state: "unknown", failingChecks: [], checks: [] } }));
		expect(pane.getByText("No checks reported")).toBeInTheDocument();
		expect(pane.queryByText("Checks unavailable")).not.toBeInTheDocument();
		expect(pane.queryByTestId("pr-tab-side-loading")).not.toBeInTheDocument();
	});

	describe("before the control plane's summary arrives", () => {
		// No summary in the cache, and its read never answers: the session's own facts stand in.
		const renderFromFacts = (facts: Partial<NonNullable<WorkspaceSession["prs"]>[number]>) => {
			const session = cloudSession();
			session.prs = [{ ...session.prs![0]!, ...facts }];
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<PRTabPane session={session} url={PR_URL} variant="sidebar" />
					</TooltipProvider>
				</QueryClientProvider>,
			);
			return within(screen.getByTestId("pr-tab-pane"));
		};

		it("says the details are unavailable once the read failed, instead of loading for good", async () => {
			cloudMock.listSessionPullRequests.mockImplementationOnce(async () => { throw new Error("control plane down"); });
			cloudMock.listSessionPullRequests.mockImplementationOnce(async () => { throw new Error("control plane down"); });
			const pane = renderFromFacts({ ci: "passing" });
			// The hook retries once before the read settles as failed.
			expect(await pane.findAllByText("Couldn't load this PR's details.", undefined, { timeout: 5000 })).toHaveLength(2);
			expect(pane.queryByTestId("pr-tab-side-loading")).not.toBeInTheDocument();
			expect(pane.queryByText("No reviewers")).not.toBeInTheDocument();
		});

		it("says the details are unavailable when the control plane doesn't list the PR", async () => {
			cloudMock.listSessionPullRequests.mockImplementationOnce(async () => ({ sessionId: "sess-1", pullRequests: [] }));
			const pane = renderFromFacts({ ci: "passing" });
			expect(await pane.findAllByText("Couldn't load this PR's details.")).toHaveLength(2);
			expect(pane.queryByTestId("pr-tab-side-loading")).not.toBeInTheDocument();
		});

		it("keeps reviewers and checks loading instead of saying there are none", () => {
			const pane = renderFromFacts({ ci: "passing" });
			expect(cloudMock.listSessionPullRequests).toHaveBeenCalled();
			expect(pane.queryByText("No reviewers")).not.toBeInTheDocument();
			expect(pane.queryByText("No checks reported")).not.toBeInTheDocument();
			expect(pane.queryByText("Checks passing")).not.toBeInTheDocument();
			// One skeleton for Reviewers, one for Checks.
			expect(pane.getAllByTestId("pr-tab-side-loading")).toHaveLength(2);
		});

		it.each([
			["the summary read failed", () => {
				cloudMock.listSessionPullRequests.mockImplementationOnce(async () => { throw new Error("control plane down"); });
				cloudMock.listSessionPullRequests.mockImplementationOnce(async () => { throw new Error("control plane down"); });
			}],
			["the control plane doesn't list the PR", () => {
				cloudMock.listSessionPullRequests.mockImplementationOnce(async () => ({ sessionId: "sess-1", pullRequests: [] }));
			}],
		])("says its description and comments are unavailable where the PR view is offered and %s", async (_case, arrange) => {
			offering.features = ["pull-request.view"];
			arrange();
			const pane = renderFromFacts({ ci: "passing" });
			expect(await within(pane.getByTestId("pr-description")).findByText("Couldn't load this PR's details.", {}, { timeout: 5000 })).toBeInTheDocument();
			await userEvent.click(pane.getByRole("tab", { name: /Comments/ }));
			expect(await pane.findAllByText("Couldn't load this PR's details.")).not.toHaveLength(0);
			expect(pane.queryByText("Details load on the next sync.")).not.toBeInTheDocument();
			expect(cloudMock.getPullRequestDetails).not.toHaveBeenCalled();
		});

		it("reads the PR's details once, when the control plane's summary comes, not first on the facts", async () => {
			offering.features = ["pull-request.view"];
			let answer: (value: unknown) => void = () => {};
			cloudMock.listSessionPullRequests.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
			renderFromFacts({ ci: "passing" });
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(cloudMock.getPullRequestDetails).not.toHaveBeenCalled();
			await act(async () => answer({ sessionId: "sess-1", pullRequests: [cloudPR()] }));
			await waitFor(() => expect(cloudMock.getPullRequestDetails).toHaveBeenCalledTimes(1));
		});

		it("names the failing checks the session's facts know, without a passed count", () => {
			const pane = renderFromFacts({ ci: "failing", failingChecks: [{ name: "unit", status: "failed", conclusion: "failure" }] });
			expect(within(pane.getByRole("list", { name: "Checks" })).getByText("unit")).toBeInTheDocument();
			expect(pane.queryByRole("img", { name: /passed/ })).not.toBeInTheDocument();
			expect(pane.queryByText("No checks reported")).not.toBeInTheDocument();
		});
	});

	describe("its action button, by who may merge it", () => {
		it("merges through the control plane where AO can merge it, with Merge on GitHub in its menu", async () => {
			const pane = renderCloudPR(cloudPR());
			await userEvent.click(pane.getByRole("button", { name: "More actions for PR #7" }));
			// Without the PR view the control plane picks no method and changes no state.
			expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
			expect(screen.queryByRole("menuitem", { name: "Close pull request" })).not.toBeInTheDocument();
			await userEvent.click(await screen.findByRole("menuitem", { name: "Merge on GitHub" }));
			expect(openExternalMock).toHaveBeenCalledWith(PR_URL);

			const merge = pane.getByRole("button", { name: "Merge PR #7" });
			expect(merge).toBeEnabled();
			await userEvent.click(merge);
			// No method: an older control plane refuses the field.
			await waitFor(() => expect(cloudMock.mergePullRequest).toHaveBeenCalledWith("org-1", "sess-1", 7, PR_URL, "head-7"));
			// Merged at once, as a local PR's merge shows it; the next read confirms it.
			await waitFor(() => expect(pane.getByTestId("pr-state")).toHaveTextContent("Merged"));
		});

		it("greys out Merge with the reason while checks fail", () => {
			const pane = renderCloudPR(cloudPR({
				ci: { state: "failing", failingChecks: [{ name: "unit", status: "failed", conclusion: "failure" }], checks: [check("unit", "failed")] },
			}));
			const merge = pane.getByRole("button", { name: "Merge PR #7" });
			expect(merge).toBeDisabled();
			expect(merge).toHaveAttribute("title", expect.stringMatching(/check/i));
		});

		it("offers Merge on GitHub where only GitHub can merge it", () => {
			const pane = renderCloudPR(cloudPR({ mergeAccess: { permission: "write", via: "github" } }));
			expect(pane.queryByRole("button", { name: "Merge PR #7" })).not.toBeInTheDocument();
			expect(pane.getByRole("link", { name: "Merge PR #7 on GitHub" })).toHaveAttribute("href", PR_URL);
		});

		it("says a maintainer has to merge it without write access", () => {
			const pane = renderCloudPR(cloudPR({ mergeAccess: { permission: "read", via: "none" } }));
			expect(pane.queryByRole("button", { name: "Merge PR #7" })).not.toBeInTheDocument();
			expect(within(pane.getByTestId("pr-action-button")).getByRole("link", { name: "Open PR #7" })).toBeInTheDocument();
			expect(pane.getByTestId("pr-merge-maintainer")).toHaveTextContent("Waiting for a maintainer to merge");
			// The side column doesn't call it ready to merge either.
			expect(pane.getByText("Ready for a maintainer")).toBeInTheDocument();
		});

		it("lets someone the session was shared with ask the owner to merge", async () => {
			const pane = renderCloudPR(cloudPR(), cloudSession({ shared: true }));
			expect(pane.queryByRole("button", { name: "Merge PR #7" })).not.toBeInTheDocument();
			await userEvent.click(pane.getByRole("button", { name: "Ask the owner to merge #7" }));
			await waitFor(() => expect(cloudMock.requestPullRequestMerge).toHaveBeenCalledWith("org-1", "sess-1", 7, PR_URL));
			expect(cloudMock.mergePullRequest).not.toHaveBeenCalled();
		});
	});
});

describe("a Cloud PR's view where the control plane serves the PR view", () => {
	const details = {
		description: "Keeps **one** plan card per prompt.",
		descriptionTruncated: false,
		labels: [{ name: "bug", color: "d73a4a" }],
		requestedReviewers: [{ login: "coderabbitai" }],
		commitCount: 3,
		commits: [{ sha: "c3", headline: "third" }],
		conversation: [{ id: "IC_1", author: "grace", body: "Can this land today?", isBot: false, createdAt: "2026-12-04T09:00:00Z" }],
		threads: [{ id: "RT_1", path: "src/plan.ts", line: 12, resolved: false, comments: [{ id: "RC_1", author: "linus", body: "Rename this.", isBot: false }] }],
		observedAt: "2026-12-04T10:00:00Z",
	};
	beforeEach(() => {
		offering.features = ["pull-request.view"];
	});

	it("shows its description and conversation, as a local PR's view does", async () => {
		cloudMock.getPullRequestDetails.mockResolvedValue(details);
		const pane = renderCloudPR(cloudPR());
		await waitFor(() => expect(cloudMock.getPullRequestDetails).toHaveBeenCalledWith("org-1", "sess-1", 7, PR_URL, expect.anything()));
		expect(await pane.findByText("one")).toBeInTheDocument();
		expect(pane.getByTestId("pr-tab-commit-count")).toHaveTextContent("3 commits");
		expect(pane.getByText("coderabbitai")).toBeInTheDocument();

		await userEvent.click(pane.getByRole("tab", { name: /Comments/ }));
		expect(await pane.findByText("Can this land today?")).toBeInTheDocument();
		expect(pane.getByText("Rename this.")).toBeInTheDocument();
	});

	it("says its details are loading until they come, then unavailable if the read fails", async () => {
		cloudMock.getPullRequestDetails.mockRejectedValue(new Error("GitHub could not read this pull request's details."));
		const pane = renderCloudPR(cloudPR());
		expect(within(pane.getByTestId("pr-description")).getByText("Details load on the next sync.")).toBeInTheDocument();
		// After its one retry.
		expect(await within(pane.getByTestId("pr-description")).findByText("Couldn't load this PR's details.", {}, { timeout: 4000 })).toBeInTheDocument();
	});

	it("changes its state as its owner, from the state pill, and keeps it until GitHub's webhook says so", async () => {
		// The control plane's list still has the old state until the webhook lands.
		cloudMock.listSessionPullRequests.mockReset().mockResolvedValue({ sessionId: "sess-1", pullRequests: [cloudPR()] });
		const pane = renderCloudPR(cloudPR());
		await waitFor(() => expect(cloudMock.listSessionPullRequests).toHaveBeenCalled());
		const reads = cloudMock.listSessionPullRequests.mock.calls.length;
		await userEvent.click(pane.getByRole("button", { name: "Change the state of PR #7, now Open" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Convert to draft" }));
		await waitFor(() => expect(cloudMock.changePullRequestState).toHaveBeenCalledWith("org-1", "sess-1", 7, PR_URL, "draft"));
		await waitFor(() => expect(pane.getByTestId("pr-state")).toHaveTextContent("Draft"));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(cloudMock.listSessionPullRequests).toHaveBeenCalledTimes(reads);
		expect(pane.getByTestId("pr-state")).toHaveTextContent("Draft");
	});

	it("leaves a guest's pill a label: the owner changes it", () => {
		const pane = renderCloudPR(cloudPR(), cloudSession({ shared: true }));
		expect(pane.getByTestId("pr-state").tagName).toBe("SPAN");
	});

	it("merges on its own through the control plane, whatever stack a local view of the same URL cached", async () => {
		const layer = (number: number) => ({
			ci: "passing", headBranch: `layer-${number}`, headSha: `head-${number}`, mergeability: "mergeable", number, reviewDecision: "none", state: "open", title: `Layer ${number}`, url: `https://github.com/acme/app/pull/${number}`,
		});
		const pane = renderCloudPR(cloudPR(), cloudSession(), (client) => client.setQueryData(prStackQueryKey(PR_URL), {
			stack: { baseBranch: "main", layers: [layer(6), { ...layer(7), url: PR_URL, headSha: "head-7" }], number: 40, open: true, url: "https://github.com/acme/app/stack/40" },
		}));
		await userEvent.click(pane.getByRole("button", { name: "Squash and merge: PR #7" }));
		await waitFor(() => expect(cloudMock.mergePullRequest).toHaveBeenCalledWith("org-1", "sess-1", 7, PR_URL, "head-7", { method: "squash" }));
		expect(pane.queryByText(/Merge through/)).not.toBeInTheDocument();
	});

	it("merges with the method picked in its menu", async () => {
		const pane = renderCloudPR(cloudPR());
		await userEvent.click(pane.getByRole("button", { name: "More actions for PR #7" }));
		expect(await screen.findByRole("menuitem", { name: "Close pull request" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Rebase and merge" }));
		await userEvent.click(pane.getByRole("button", { name: "Rebase and merge: PR #7" }));
		await waitFor(() => expect(cloudMock.mergePullRequest).toHaveBeenCalledWith("org-1", "sess-1", 7, PR_URL, "head-7", { method: "rebase" }));
	});
});

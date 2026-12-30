import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { noPRDetails } from "../lib/pr-display";
import { aoBridge } from "../lib/bridge";
import { ScreenshotReview } from "./PRScreenshots";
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

function renderButton(state: SessionPRSummary["state"], queryClient = new QueryClient()) {
	render(
		<QueryClientProvider client={queryClient}>
			<PRActionButton canMerge cloud={{ orgId: "org-1" } as never} pr={pr(state)} sessionId="s-1" />
		</QueryClientProvider>,
	);
	return queryClient;
}

describe("PRActionButton in AO Cloud", () => {
	// Squash is the control plane's default, so a merge with it sends no method,
	// as before the method was offered.
	it("merges with local AO's default method through the control plane", async () => {
		cloudCp.mergeSessionPullRequest.mockReset().mockResolvedValue({ status: "merge_accepted" });
		renderButton("open");
		fireEvent.click(screen.getByRole("button", { name: "Squash and merge: PR #7" }));
		await waitFor(() => expect(cloudCp.mergeSessionPullRequest).toHaveBeenCalledWith("org-1", "s-1", 7, { prUrl: "https://github.com/o/r/pull/7", expectedHeadSha: "abc" }));
	});

	// A local session may have read the same PR's stack: a Cloud merge never takes that path.
	it("merges a Cloud PR on its own even when a local stack is cached for it", async () => {
		cloudCp.mergeSessionPullRequest.mockReset().mockResolvedValue({ status: "merge_accepted" });
		const queryClient = new QueryClient();
		// An open stack of two ready layers: read, it would make this button merge through the stack on the local daemon.
		const layer = (number: number, headSha: string) => ({ number, headSha, headBranch: `l${number}`, state: "open", title: `Layer ${number}`,
			url: `https://github.com/o/r/pull/${number}`, ci: "passing", mergeability: "mergeable", reviewDecision: "approved" });
		queryClient.setQueryData(["pr-stack", "local", "https://github.com/o/r/pull/7"], { stack: {
			number: 1, url: "https://github.com/o/r/pull/6", baseBranch: "main", open: true, layers: [layer(6, "a6"), layer(7, "abc")],
		} });
		renderButton("open", queryClient);
		fireEvent.click(screen.getByRole("button", { name: "Squash and merge: PR #7" }));
		await waitFor(() => expect(cloudCp.mergeSessionPullRequest).toHaveBeenCalledTimes(1));
		expect(screen.queryByText(/Merge through/)).not.toBeInTheDocument();
	});

	// The tab reads the control plane's summary: a confirmed change shows there at once.
	it("shows a confirmed state change in the Cloud summary before it is read again", async () => {
		cloudCp.changePullRequestState.mockReset().mockResolvedValue({ ok: true });
		const queryClient = new QueryClient();
		const key = ["cloud-session-scm-summary", "https://cloud.test", "org-1", "s-1"];
		queryClient.setQueryData(key, { prs: [pr("draft")], linkedPrs: [] });
		renderButton("draft", queryClient);
		fireEvent.click(screen.getByRole("button", { name: "Ready for review" }));
		await waitFor(() => expect(queryClient.getQueryData<{ prs: SessionPRSummary[] }>(key)?.prs[0]?.state).toBe("open"));
	});

	it("marks a draft ready for review as the person", async () => {
		cloudCp.changePullRequestState.mockResolvedValue({ ok: true });
		renderButton("draft");
		fireEvent.click(screen.getByRole("button", { name: "Ready for review" }));
		await waitFor(() => expect(cloudCp.changePullRequestState).toHaveBeenCalledWith("org-1", "s-1", 7, { prUrl: "https://github.com/o/r/pull/7", action: "ready" }));
	});
});

it("publishes only the reviewed PR preview after explicit selection, never on cancel", async () => {
	const publish = vi.spyOn(aoBridge.cloudShare, "publishPRScreenshots").mockResolvedValue(undefined);
	const client = {
		listPRScreenshots: async () => ({ links: [] }),
		listSessionArtifacts: async () => ({ artifacts: ["before.png", "after.png"].map((name) => ({ registered: true, name, path: name, sha256: name, size: 10 })) }),
		previewPRScreenshot: async (_org: string, _session: string, _number: number, { path }: { path: string }) => ({ preview: "reviewed-" + path, expires: 100, png: "AA==" }),
	};
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ScreenshotReview userId="person" baseUrl="https://cloud.test" client={client as never} orgId="org" sessionId="session" pr={pr("open")} />
		</QueryClientProvider>,
	);
	const open = () => fireEvent.click(screen.getByRole("button", { name: "Screenshots" }));
	open();
	fireEvent.load(await screen.findByAltText("before.png"));
	fireEvent.click(screen.getByRole("checkbox", { name: "before.png" }));
	fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(publish).not.toHaveBeenCalled();
	open();
	fireEvent.load(await screen.findByAltText("after.png"));
	expect(screen.getByRole("button", { name: "Publish publicly (0)" })).toBeDisabled();
	fireEvent.click(screen.getByRole("checkbox", { name: "after.png" }));
	fireEvent.click(screen.getByRole("button", { name: "Publish publicly (1)" }));
	await waitFor(() => expect(publish).toHaveBeenCalledWith({
		orgId: "org", sessionId: "session", prUrl: pr("open").url, number: 7, public: true,
		images: [{ path: "after.png", sha256: "after.png", preview: "reviewed-after.png", expires: 100, position: "After" }],
	}));
	publish.mockRestore();
});

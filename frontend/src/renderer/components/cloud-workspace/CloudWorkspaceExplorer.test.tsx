// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloudWorkspaceReviewQueryKey, REVIEW_SUMMARY_MAX_FAILED_POLLS } from "../../hooks/useCloudWorkspaceReview";
import type { CloudCpWorkspaceReviewFileSummary, CloudCpWorkspaceReviewResponse } from "../../lib/cloud-cp";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { noteCloudWorkerStarting, resetCloudWorkerStartingForTests, WORKER_STARTING_CODE } from "../../lib/cloud-worker-starting";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import { TooltipProvider } from "../ui/tooltip";
import { CloudWorkspaceExplorer } from "./CloudWorkspaceExplorer";

const { getWorkspaceBranches, getWorkspaceCommitSelection, getWorkspaceHistory, getWorkspaceReview, getWorkspaceReviewDiffs, getWorkspaceReviewTree, resumeSession, retrySessionStartup, searchWorkspaceReview, sendSessionMessage } = vi.hoisted(() => ({
	getWorkspaceBranches: vi.fn(),
	getWorkspaceCommitSelection: vi.fn(),
	getWorkspaceHistory: vi.fn(),
	getWorkspaceReview: vi.fn(),
	resumeSession: vi.fn(),
	retrySessionStartup: vi.fn(),
	getWorkspaceReviewDiffs: vi.fn(),
	getWorkspaceReviewTree: vi.fn(),
	searchWorkspaceReview: vi.fn(),
	sendSessionMessage: vi.fn(),
}));

vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ baseUrl: "https://cloud.test", ready: true, client: { getWorkspaceBranches, getWorkspaceCommitSelection, getWorkspaceHistory, getWorkspaceReview, getWorkspaceReviewDiffs, getWorkspaceReviewTree, resumeSession, retrySessionStartup, searchWorkspaceReview, sendSessionMessage } }),
}));
vi.mock("../../hooks/useCloudWorkspaceReview", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hooks/useCloudWorkspaceReview")>();
	return { ...actual, useCloudWorkspaceReviewEvents: () => undefined };
});
const session: WorkspaceSession = {
	branch: "ao/cloud", cloud: { orgId: "org-1", sandboxProvider: "nodeops" }, id: "session-1", prs: [],
	provider: "codex", status: "working", title: "Cloud", updatedAt: "2026-09-20T00:00:00Z",
	workspaceId: "workspace-1", workspaceName: "Cloud workspace", runtimeConnected: true,
};

const startingAnswer = () => new CloudCpError("The session's workspace is still starting.", { status: 503, code: WORKER_STARTING_CODE, retryAfterMs: 1_000 });

const changed = (path: string, status: CloudCpWorkspaceReviewFileSummary["status"] = "modified"): CloudCpWorkspaceReviewFileSummary => ({
	path, status, additions: 1, deletions: 0, size: 10, binary: false, editable: true, fileFingerprint: `fp:${path}`,
});

function mixedReview(): CloudCpWorkspaceReviewResponse {
	const shared = changed("src/App.tsx");
	const staged = changed("src/staged.ts");
	const untracked = changed("notes.txt", "untracked");
	const committed = changed("src/old.ts");
	return {
		workspaceVersion: "v1", files: [shared, staged, untracked, committed], truncated: false,
		sections: { unstaged: [shared], staged: [shared, staged], untracked: [untracked], committed: [committed] },
		commits: [{ sha: "abcdef123", subject: "Previous work", author: "Ada", timestamp: "2026-09-20T00:00:00Z", files: [committed] }],
		summary: { files: 4, additions: 4, deletions: 0 },
	};
}

function RemountingExplorer({ activeSession }: { activeSession: WorkspaceSession }) {
	const [maximized, setMaximized] = useState(false);
	return <div data-testid={maximized ? "portal-review" : "inline-review"}>
		<CloudWorkspaceExplorer key={`${activeSession.id}:${maximized ? "portal" : "inline"}`} isMaximized={maximized} onToggleMaximized={setMaximized} session={activeSession} />
	</div>;
}

function renderExplorer(activeSession: WorkspaceSession = session, queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	return render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider><RemountingExplorer activeSession={activeSession} /></TooltipProvider>
		</QueryClientProvider>,
	);
}

function mockRepositories() {
	const main = mixedReview();
	main.repositories = [
		{ name: "repository", label: "alice", main: true, present: true },
		{ name: "11x", present: true },
	];
	const sibling = mixedReview();
	sibling.sections = { unstaged: [], staged: [], untracked: [changed("src/App.tsx", "untracked")], committed: [changed("src/old.ts")] };
	sibling.commits = [{ ...sibling.commits[0], sha: "987654321", subject: "Sibling work" }];
	getWorkspaceReview.mockImplementation((_org: string, _session: string, options?: { repository?: string }) =>
		Promise.resolve(options?.repository === "11x" ? sibling : main));
	getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
}

describe("CloudWorkspaceExplorer", () => {
	beforeEach(() => {
		getWorkspaceReview.mockReset();
		getWorkspaceReviewDiffs.mockReset();
		// A worker that predates review views, unless a test says otherwise.
		getWorkspaceBranches.mockReset().mockRejectedValue(new CloudCpError("unsupported", { status: 501, code: "WORKSPACE_VIEW_UNSUPPORTED" }));
		getWorkspaceHistory.mockReset();
		getWorkspaceCommitSelection.mockReset();
		getWorkspaceReviewTree.mockReset();
		searchWorkspaceReview.mockReset().mockResolvedValue({ results: [] });
		window.localStorage.clear();
		useUiStore.setState({ inspectorSessions: {} });
	});

	// A summary that kept failing is no longer polled: the panel says so next
	// to its Retry, and Retry asks once and resumes the poll when it answers.
	it("says when it stopped checking a summary that kept failing, and its Retry asks again", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const failure = new CloudCpError("The worker could not read the workspace.", { status: 409 });
		getWorkspaceReview.mockReset().mockRejectedValue(failure);
		const key = [...cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", "session-1"), "summary"];
		queryClient.getQueryCache().build(queryClient, { queryKey: key }).setState({
			status: "error", error: failure, errorUpdateCount: REVIEW_SUMMARY_MAX_FAILED_POLLS, errorUpdatedAt: Date.now(),
			fetchFailureCount: 1, fetchFailureReason: failure,
		});
		renderExplorer(session, queryClient);
		expect(await screen.findByTestId("cloud-review-polling-stopped")).toHaveTextContent("Stopped checking after repeated failures.");
		expect(screen.getByText("The worker could not read the workspace.", { exact: false })).toBeInTheDocument();
		const calls = getWorkspaceReview.mock.calls.length;

		getWorkspaceReview.mockResolvedValue(mixedReview());
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(screen.queryByTestId("cloud-review-polling-stopped")).not.toBeInTheDocument());
		expect(getWorkspaceReview).toHaveBeenCalledTimes(calls + 1);
	});

	it("does not ask a waking session's absent worker for its files, and keeps what it read before", async () => {
		const review = {
			workspaceVersion: "v1", files: [], truncated: false,
			sections: { staged: [], unstaged: [changed("src/App.tsx")], untracked: [], committed: [] }, commits: [],
			summary: { files: 1, additions: 1, deletions: 0 },
		};
		getWorkspaceReview.mockResolvedValue(review);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={{ ...session, runtimeConnected: false }} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByText("Loading files...")).toBeInTheDocument();
		expect(getWorkspaceReview).not.toHaveBeenCalled();
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={session} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(await screen.findByText("src/App.tsx")).toBeInTheDocument();
		const calls = getWorkspaceReview.mock.calls.length;
		// The worker goes away again (a pause): the files read stay, and nothing more is asked.
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={{ ...session, runtimeConnected: false }} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByText("src/App.tsx")).toBeInTheDocument();
		expect(getWorkspaceReview).toHaveBeenCalledTimes(calls);
	});

	it("does not ask a worker still preparing its workspace for its files, and asks once it is ready", async () => {
		resetCloudWorkerStartingForTests();
		getWorkspaceReview.mockReset().mockResolvedValue(mixedReview());
		noteCloudWorkerStarting("org-1", session.id, startingAnswer());
		renderExplorer();
		expect(screen.getByText("Loading files...")).toBeInTheDocument();
		expect(getWorkspaceReview).not.toHaveBeenCalled();
		expect(await screen.findByText("src/App.tsx", undefined, { timeout: 3_000 })).toBeInTheDocument();
		expect(getWorkspaceReview).toHaveBeenCalledTimes(1);
	});

	it("keeps loading while the worker answers that it is still starting, and asks again only after its Retry-After", async () => {
		resetCloudWorkerStartingForTests();
		getWorkspaceReview.mockReset().mockRejectedValueOnce(startingAnswer()).mockResolvedValue(mixedReview());
		renderExplorer();
		await waitFor(() => expect(getWorkspaceReview).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 300));
		// Still starting is not an error, and the 5 second poll does not ask again meanwhile.
		expect(screen.getByText("Loading files...")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
		expect(getWorkspaceReview).toHaveBeenCalledTimes(1);
		expect(await screen.findByText("src/App.tsx", undefined, { timeout: 3_000 })).toBeInTheDocument();
		expect(getWorkspaceReview).toHaveBeenCalledTimes(2);
	});

	it("keeps loading the file tree while the worker answers that it is still starting, and asks again after its Retry-After", async () => {
		resetCloudWorkerStartingForTests();
		getWorkspaceReview.mockReset().mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		getWorkspaceReviewTree.mockRejectedValueOnce(startingAnswer())
			.mockResolvedValue({ path: "", truncated: false, entries: [{ name: "notes.txt", path: "notes.txt", type: "file", status: "untracked", size: 5 }] });
		renderExplorer();
		await userEvent.click(await screen.findByRole("tab", { name: "Files" }));
		await waitFor(() => expect(getWorkspaceReviewTree).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 300));
		// Still starting is not an error: no 409 message, no Retry.
		expect(screen.getByText("Loading files...")).toBeInTheDocument();
		expect(screen.queryByText("The session's workspace is still starting.")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
		expect(getWorkspaceReviewTree).toHaveBeenCalledTimes(1);
		expect(await screen.findByRole("treeitem", { name: /notes\.txt/ }, { timeout: 3_000 })).toBeInTheDocument();
		expect(getWorkspaceReviewTree).toHaveBeenCalledTimes(2);
		resetCloudWorkerStartingForTests();
	});

	it("keeps the file tree read before on screen while the session's reads wait, and reads it again once they may", async () => {
		resetCloudWorkerStartingForTests();
		getWorkspaceReview.mockReset().mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		getWorkspaceReviewTree.mockResolvedValue({ path: "", truncated: false, entries: [{ name: "notes.txt", path: "notes.txt", type: "file", status: "untracked", size: 5 }] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderExplorer(session, queryClient);
		await userEvent.click(await screen.findByRole("tab", { name: "Files" }));
		expect(await screen.findByRole("treeitem", { name: /notes\.txt/ })).toBeInTheDocument();
		const calls = getWorkspaceReviewTree.mock.calls.length;
		act(() => { noteCloudWorkerStarting("org-1", session.id, startingAnswer()); });
		await act(async () => { await queryClient.invalidateQueries({ queryKey: cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", session.id) }); });
		// The worker is not asked meanwhile, and what it answered before stays.
		expect(screen.getByRole("treeitem", { name: /notes\.txt/ })).toBeInTheDocument();
		expect(getWorkspaceReviewTree).toHaveBeenCalledTimes(calls);
		await waitFor(() => expect(getWorkspaceReviewTree.mock.calls.length).toBeGreaterThan(calls), { timeout: 3_000 });
		expect(screen.getByRole("treeitem", { name: /notes\.txt/ })).toBeInTheDocument();
		resetCloudWorkerStartingForTests();
	});

	it("sends one startup retry for a double Retry while it is in flight", async () => {
		let answer: (value: unknown) => void = () => undefined;
		retrySessionStartup.mockReset().mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
		const gaveUp: WorkspaceSession = {
			...session, runtimeConnected: false,
			cloud: { orgId: "org-1", sandboxProvider: "nodeops", runtimeState: "terminated", startupError: { code: "sandbox_start_failed", message: "The sandbox could not start.", at: "2026-10-31T00:00:00Z" } },
		};
		renderExplorer(gaveUp);
		const retry = screen.getByRole("button", { name: "Retry" });
		await userEvent.click(retry);
		await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled());
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(retrySessionStartup).toHaveBeenCalledTimes(1);
		await act(async () => answer({}));
		await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
	});

	it("says a session whose worker will not come back has no files, instead of loading forever", async () => {
		resumeSession.mockReset().mockResolvedValue({});
		retrySessionStartup.mockReset().mockResolvedValue({});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const gaveUp: WorkspaceSession = {
			...session, runtimeConnected: false,
			cloud: { orgId: "org-1", sandboxProvider: "nodeops", runtimeState: "terminated", startupError: { code: "sandbox_start_failed", message: "The sandbox could not start.", at: "2026-10-31T00:00:00Z" } },
		};
		const view = render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={gaveUp} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByText("The sandbox could not start.")).toBeInTheDocument();
		expect(screen.queryByText("Loading files...")).not.toBeInTheDocument();
		expect(getWorkspaceReview).not.toHaveBeenCalled();
		// Retry asks AO to retry the failed startup. A resume would leave a
		// session AO parked after a failed start parked (prod: five resumes
		// that each answered and started nothing).
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(retrySessionStartup).toHaveBeenCalledWith("org-1", "session-1");
		expect(resumeSession).not.toHaveBeenCalled();
		// A deleted session's worker is gone for good: no Retry.
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={{ ...session, runtimeConnected: false, isTerminated: true }} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByText("Files are not available for this session.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
	});

	it("wakes a session whose worker could not prepare its workspace, which prepares it again as it starts", async () => {
		resumeSession.mockReset().mockResolvedValue({});
		retrySessionStartup.mockReset().mockResolvedValue({});
		renderExplorer({
			...session, runtimeConnected: false,
			cloud: { orgId: "org-1", sandboxProvider: "freestyle", runtimeState: "stopped", startupError: { code: "repository_checkout_failed", message: "The repository checkout failed.", at: "2026-10-31T00:00:00Z" } },
		});
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(resumeSession).toHaveBeenCalledWith("org-1", "session-1");
		expect(retrySessionStartup).not.toHaveBeenCalled();
	});

	it("wakes a runtime that ended without a startup reason, which AO did not park", async () => {
		resumeSession.mockReset().mockResolvedValue({});
		retrySessionStartup.mockReset().mockResolvedValue({});
		renderExplorer({ ...session, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", runtimeState: "terminated" } });
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(resumeSession).toHaveBeenCalledWith("org-1", "session-1");
		expect(retrySessionStartup).not.toHaveBeenCalled();
	});

	it("wakes a paused session only for a shown Files view with nothing read before", async () => {
		resumeSession.mockReset().mockResolvedValue({});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const paused: WorkspaceSession = { ...session, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } };
		const explorer = (visible: boolean) => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={paused} visible={visible} /></TooltipProvider>
			</QueryClientProvider>
		);
		const view = render(explorer(false));
		await act(async () => { await Promise.resolve(); });
		expect(resumeSession).not.toHaveBeenCalled();
		view.rerender(explorer(true));
		await waitFor(() => expect(resumeSession).toHaveBeenCalledTimes(1));
		view.unmount();

		resumeSession.mockClear();
		const clean = mixedReview();
		clean.files = [];
		clean.sections = { unstaged: [], staged: [], untracked: [], committed: [] };
		clean.commits = [];
		queryClient.setQueryData([...cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", "session-1"), "summary"], clean);
		const cached = render(explorer(true));
		await act(async () => { await Promise.resolve(); });
		expect(resumeSession).not.toHaveBeenCalled();
		act(() => useUiStore.getState().setCloudReviewUi(session.id, "", { showChanges: false }));
		cached.rerender(explorer(true));
		await waitFor(() => expect(resumeSession).toHaveBeenCalledTimes(1));
	});

	it("wakes a paused session for changed files whose diffs it has not read", async () => {
		resumeSession.mockReset().mockResolvedValue({});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData([...cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", "session-1"), "summary"], mixedReview());
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={{ ...session, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } }} /></TooltipProvider>
			</QueryClientProvider>,
		);
		await waitFor(() => expect(resumeSession).toHaveBeenCalledTimes(1));
	});

	it("keeps a cached tree paused and wakes for a folder it has not read", async () => {
		resumeSession.mockReset().mockResolvedValue({});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", "session-1");
		queryClient.setQueryData([...key, "summary"], mixedReview());
		queryClient.setQueryData([...key, "tree", ""], { entries: [{ type: "dir", name: "src", path: "src" }] });
		act(() => useUiStore.getState().setCloudReviewUi(session.id, "", { showChanges: false }));
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={{ ...session, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } }} /></TooltipProvider>
			</QueryClientProvider>,
		);
		const folder = await screen.findByRole("treeitem", { name: /src/ });
		expect(resumeSession).not.toHaveBeenCalled();
		await userEvent.click(folder);
		await waitFor(() => expect(resumeSession).toHaveBeenCalledTimes(1));
	});

	it("keeps an earlier session's failed Files wake off the session shown now", async () => {
		let refuse: (error: unknown) => void = () => {};
		resumeSession.mockReset().mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; })).mockResolvedValue({});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const paused = (id: string): WorkspaceSession => ({ ...session, id, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } });
		const explorer = (id: string) => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={paused(id)} /></TooltipProvider>
			</QueryClientProvider>
		);
		const view = render(explorer("session-a"));
		await waitFor(() => expect(resumeSession).toHaveBeenCalledWith("org-1", "session-a"));
		view.rerender(explorer("session-b"));
		await waitFor(() => expect(resumeSession).toHaveBeenCalledWith("org-1", "session-b"));
		await act(async () => { refuse(new Error("Session A could not wake")); await Promise.resolve(); });
		expect(screen.queryByText("Session A could not wake")).not.toBeInTheDocument();
		expect(screen.getByText("Loading files...")).toBeInTheDocument();

		resumeSession.mockReset().mockRejectedValue(new Error("Session C could not wake"));
		view.rerender(explorer("session-c"));
		expect(await screen.findByText("Session C could not wake")).toBeInTheDocument();
		getWorkspaceReview.mockReset().mockReturnValue(new Promise(() => {}));
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={{ ...session, id: "session-d" }} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.queryByText("Session C could not wake")).not.toBeInTheDocument();
		expect(screen.getByText("Loading files...")).toBeInTheDocument();
	});

	it("drops an automatic wake's refusal when the pause ends, including one that lands late", async () => {
		getWorkspaceReview.mockReset().mockReturnValue(new Promise(() => {}));
		resumeSession.mockReset().mockRejectedValueOnce(new Error("Refused while paused"));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const paused: WorkspaceSession = { ...session, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } };
		const running: WorkspaceSession = { ...paused, runtimeConnected: true, cloud: { ...paused.cloud!, desiredState: "running", observedState: "running" } };
		const explorer = (shown: WorkspaceSession) => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={shown} /></TooltipProvider>
			</QueryClientProvider>
		);
		const view = render(explorer(paused));
		expect(await screen.findByText("Refused while paused")).toBeInTheDocument();
		view.rerender(explorer(running));
		expect(screen.queryByText("Refused while paused")).not.toBeInTheDocument();
		expect(screen.getByText("Loading files...")).toBeInTheDocument();

		let refuse: (error: unknown) => void = () => {};
		resumeSession.mockReset().mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
		view.rerender(explorer(paused));
		expect(screen.queryByText("Refused while paused")).not.toBeInTheDocument();
		await waitFor(() => expect(resumeSession).toHaveBeenCalledTimes(1));
		view.rerender(explorer(running));
		await act(async () => { refuse(new Error("Late refusal")); await Promise.resolve(); });
		view.rerender(explorer(paused));
		expect(screen.queryByText("Late refusal")).not.toBeInTheDocument();
	});

	it("shows a refused wake over cached files, keeping them, with a Retry", async () => {
		resumeSession.mockReset().mockRejectedValueOnce(new Error("Could not wake")).mockResolvedValue({});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData([...cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", "session-1"), "summary"], mixedReview());
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><CloudWorkspaceExplorer session={{ ...session, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } }} /></TooltipProvider>
			</QueryClientProvider>,
		);
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("Could not wake");
		expect(screen.getAllByText("src/App.tsx").length).toBeGreaterThan(0);
		await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
		expect(resumeSession).toHaveBeenCalledTimes(2);
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
	});

	it("shows a refused Files wake with a Retry that resumes again", async () => {
		resumeSession.mockReset().mockRejectedValueOnce(new Error("Network unavailable")).mockResolvedValue({});
		renderExplorer({ ...session, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } });
		expect(await screen.findByText("Network unavailable")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(resumeSession).toHaveBeenCalledTimes(2);
		await waitFor(() => expect(screen.queryByText("Network unavailable")).not.toBeInTheDocument());
	});

	it("offers no Retry for a parked session that was then deleted", () => {
		renderExplorer({
			...session, runtimeConnected: false, isTerminated: true,
			cloud: { orgId: "org-1", sandboxProvider: "freestyle", runtimeState: "terminated", startupError: { code: "sandbox_unresponsive", message: "The sandbox stopped responding.", at: "2026-11-26T00:00:00Z" } },
		});
		expect(screen.getByText("The sandbox stopped responding.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
	});

	it.each([
		["a session no longer waiting on a failed startup", new CloudCpError("This session is not waiting on a failed startup, so there is nothing to retry.", { status: 409, code: "startup_retry_unavailable" }), "This session can't be retried right now."],
		["any other refusal", new CloudCpError("Your plan's usage limit is reached.", { status: 402, code: "plan_required" }), "Couldn't retry: Your plan's usage limit is reached."],
	])("says why a startup retry failed (%s) as the failure card does, and sends the next Retry as a startup retry", async (_name, failure, said) => {
		resumeSession.mockReset().mockResolvedValue({});
		retrySessionStartup.mockReset().mockRejectedValueOnce(failure).mockResolvedValue({});
		renderExplorer({
			...session, runtimeConnected: false,
			cloud: { orgId: "org-1", sandboxProvider: "freestyle", runtimeState: "terminated", startupError: { code: "sandbox_unresponsive", message: "The sandbox stopped responding.", at: "2026-11-26T00:00:00Z" } },
		});
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(await screen.findByText(said)).toBeInTheDocument();
		// A retry that fails again can be sent again.
		await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(screen.queryByText(said)).not.toBeInTheDocument());
		expect(retrySessionStartup).toHaveBeenCalledTimes(2);
		expect(resumeSession).not.toHaveBeenCalled();
	});

	it("switches from categorized changes to the complete repository tree", async () => {
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [{ patch: "", truncated: false, includedPaths: [], deferred: [], errors: [] }] });
		getWorkspaceReview.mockResolvedValue({
			workspaceVersion: "v1", files: [{ path: "README.md", status: "unmodified", additions: 0, deletions: 0, size: 5, binary: false, editable: true, fileFingerprint: "fp" }],
			truncated: false, sections: { staged: [], unstaged: [{ path: "src/App.tsx", status: "modified", additions: 1, deletions: 0, size: 10, binary: false, editable: true, fileFingerprint: "fp2" }], untracked: [], committed: [] }, commits: [],
			summary: { files: 1, additions: 1, deletions: 0 },
		});
		getWorkspaceReviewTree.mockResolvedValue({ path: "", truncated: false, entries: [{ name: "README.md", path: "README.md", type: "file", status: "unmodified", size: 5 }] });
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<TooltipProvider><CloudWorkspaceExplorer session={session} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(await screen.findByText("src/App.tsx")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("tab", { name: "Files" }));
		expect(await screen.findByRole("treeitem", { name: /README\.md/ })).toBeInTheDocument();
	});

	it("keeps the combined review and its viewed records through maximize and minimize remounts", async () => {
		getWorkspaceReview.mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [{ patch: "", truncated: false, includedPaths: [], deferred: [], errors: [] }] });
		renderExplorer();

		await userEvent.click(await screen.findByRole("button", { name: /^Changes/ }));
		await userEvent.click(screen.getByRole("checkbox", { name: "Mark src/App.tsx as viewed" }));
		expect(screen.getByText("1 of 3 viewed")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByTestId("portal-review")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^Changes/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "false");
		expect(screen.getByText("1 of 3 viewed")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Return to panel" }));
		expect(await screen.findByTestId("inline-review")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^Changes/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("1 of 3 viewed")).toBeInTheDocument();
	});

	it("keeps the unclicked Staged default, viewed progress and collapse state after a summary refresh and remount", async () => {
		const initial = mixedReview();
		initial.sections.unstaged = [];
		initial.sections.untracked = [];
		getWorkspaceReview.mockResolvedValue(initial);
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderExplorer(session, queryClient);
		expect(await screen.findByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true");
		await userEvent.click(screen.getByRole("checkbox", { name: "Mark src/App.tsx as viewed" }));
		await userEvent.click(screen.getByRole("button", { name: "Collapse src/staged.ts" }));
		const updated = { ...mixedReview(), workspaceVersion: "v2" };
		getWorkspaceReview.mockResolvedValue(updated);
		queryClient.setQueryData([...cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", session.id), "summary"], updated);
		await waitFor(() => expect(screen.getByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true"));
		expect(screen.getByText("1 of 2 viewed")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Expand src/staged.ts" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("1 of 2 viewed")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Expand src/staged.ts" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Return to panel" }));
		expect(await screen.findByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true");
	});

	it("falls back from a saved sibling that is listed but no longer checked out", async () => {
		useUiStore.getState().setCloudReviewRepository(session.id, "11x");
		const summary = mixedReview();
		summary.repositories = [{ name: "repository", label: "alice", main: true, present: true }, { name: "11x", present: false }];
		getWorkspaceReview.mockResolvedValue(summary);
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		renderExplorer();
		expect(await screen.findByRole("tab", { name: "alice" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("tab", { name: "11x" })).toBeDisabled();
		expect(useUiStore.getState().inspectorSessions[session.id].cloudReviewRepository).toBe("");
		expect(getWorkspaceReview.mock.calls.some((call) => call[2]?.repository === "11x")).toBe(false);
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("tab", { name: "alice" })).toHaveAttribute("aria-selected", "true");
	});

	it("keeps All files, the filter and the selected path through maximize and minimize", async () => {
		getWorkspaceReview.mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		getWorkspaceReviewTree.mockResolvedValue({ path: "", truncated: false, entries: [{ name: "notes.txt", path: "notes.txt", type: "file", status: "untracked", size: 5 }] });
		renderExplorer();
		await userEvent.click(await screen.findByRole("tab", { name: "Files" }));
		await userEvent.click(await screen.findByRole("treeitem", { name: /notes.txt/ }));
		await userEvent.type(screen.getByRole("textbox", { name: "Filter files" }), "notes");
		for (const label of ["Maximize", "Return to panel"]) {
			await userEvent.click(screen.getByRole("button", { name: label }));
			expect(await screen.findByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
			expect(screen.getByRole("textbox", { name: "Filter files" })).toHaveValue("notes");
			await userEvent.clear(screen.getByRole("textbox", { name: "Filter files" }));
			expect(await screen.findByRole("treeitem", { name: /notes.txt/ })).toHaveAttribute("aria-selected", "true");
			await userEvent.type(screen.getByRole("textbox", { name: "Filter files" }), "notes");
		}
	});

	it.each([false, true])("uses the same emptied-scope fallback for default and explicitly selected Staged (clicked=%s)", async (clicked) => {
		const initial = mixedReview();
		initial.sections.unstaged = [];
		getWorkspaceReview.mockResolvedValue(initial);
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderExplorer(session, queryClient);
		expect(await screen.findByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true");
		if (clicked) await userEvent.click(screen.getByRole("button", { name: /^Staged/ }));
		const emptied = mixedReview();
		emptied.sections.staged = [];
		getWorkspaceReview.mockResolvedValue(emptied);
		queryClient.setQueryData([...cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", session.id), "summary"], emptied);
		await waitFor(() => expect(screen.getByRole("button", { name: /^Unstaged/ })).toHaveAttribute("aria-pressed", "true"));
		const restaged = mixedReview();
		getWorkspaceReview.mockResolvedValue(restaged);
		queryClient.setQueryData([...cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", session.id), "summary"], restaged);
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "false");
		expect(screen.getByRole("button", { name: /^Unstaged/ })).toHaveAttribute("aria-pressed", "true");
	});

	it("keeps the open commit browser and filter through remounts", async () => {
		getWorkspaceReview.mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		renderExplorer();
		await userEvent.click(await screen.findByRole("button", { name: /^Commits/ }));
		await userEvent.type(screen.getByRole("textbox", { name: "Filter files" }), "Previous");
		for (const label of ["Maximize", "Return to panel"]) {
			await userEvent.click(screen.getByRole("button", { name: label }));
			expect(await screen.findByRole("button", { name: /^Commits/ })).toHaveAttribute("aria-expanded", "true");
			expect(screen.getByRole("textbox", { name: "Filter files" })).toHaveValue("Previous");
			expect(screen.getByRole("button", { name: /Previous work/ })).toBeInTheDocument();
		}
	});

	it("closes the commit browser when the last commit disappears and keeps that fallback after remount", async () => {
		getWorkspaceReview.mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderExplorer(session, queryClient);
		await userEvent.click(await screen.findByRole("button", { name: /^Commits/ }));
		const updated = { ...mixedReview(), commits: [] };
		getWorkspaceReview.mockResolvedValue(updated);
		queryClient.setQueryData([...cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", session.id), "summary"], updated);
		await waitFor(() => expect(screen.getByRole("button", { name: /^Commits/ })).toHaveAttribute("aria-expanded", "false"));
		expect(screen.getByRole("button", { name: /^Commits/ })).toBeDisabled();
		expect(screen.getByText("src/App.tsx")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("button", { name: /^Commits/ })).toHaveAttribute("aria-expanded", "false");
	});

	it("keeps an expanded loaded deferred diff across remounts but invalidates it when its fingerprint changes", async () => {
		const summary = mixedReview();
		summary.sections.unstaged = [changed("package-lock.json")];
		getWorkspaceReview.mockResolvedValue(summary);
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderExplorer(session, queryClient);
		await userEvent.click(await screen.findByRole("button", { name: "Expand package-lock.json" }));
		await userEvent.click(screen.getByRole("button", { name: "Load diff" }));
		for (const label of ["Maximize", "Return to panel"]) {
			await userEvent.click(screen.getByRole("button", { name: label }));
			expect(await screen.findByRole("button", { name: "Collapse package-lock.json" })).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Load diff" })).not.toBeInTheDocument();
		}
		const updated = { ...summary, workspaceVersion: "v2", sections: { ...summary.sections, unstaged: [{ ...summary.sections.unstaged[0], fileFingerprint: "new-content" }] } };
		getWorkspaceReview.mockResolvedValue(updated);
		queryClient.setQueryData([...cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", session.id), "summary"], updated);
		expect(await screen.findByRole("button", { name: "Expand package-lock.json" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Expand package-lock.json" }));
		expect(screen.getByRole("button", { name: "Load diff" })).toBeInTheDocument();
	});

	it.each(["Unstaged", "Staged", "Untracked"])("keeps the %s review through a maximize remount", async (label) => {
		getWorkspaceReview.mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [{ patch: "", truncated: false, includedPaths: [], deferred: [], errors: [] }] });
		renderExplorer();

		await userEvent.click(await screen.findByRole("button", { name: new RegExp(`^${label}`) }));
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByTestId("portal-review")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: new RegExp(`^${label}`) })).toHaveAttribute("aria-pressed", "true");
	});

	it("keeps a selected commit through a maximize remount", async () => {
		getWorkspaceReview.mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [{ patch: "", truncated: false, includedPaths: [], deferred: [], errors: [] }] });
		renderExplorer();

		await userEvent.click(await screen.findByRole("button", { name: /^Commits/ }));
		await userEvent.click(screen.getByRole("button", { name: /Previous work/ }));
		await waitFor(() => expect(getWorkspaceReviewDiffs).toHaveBeenLastCalledWith("org-1", "session-1", expect.objectContaining({ scope: "committed", commitSha: "abcdef123" })));

		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByTestId("portal-review")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^Commits/ })).toHaveAttribute("aria-pressed", "true");
		await waitFor(() => expect(getWorkspaceReviewDiffs).toHaveBeenLastCalledWith("org-1", "session-1", expect.objectContaining({ scope: "committed", commitSha: "abcdef123" })));
	});

	it("restores review targets per session without carrying them to another session", async () => {
		getWorkspaceReview.mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [{ patch: "", truncated: false, includedPaths: [], deferred: [], errors: [] }] });
		const otherSession = { ...session, id: "session-2", title: "Other cloud session" };
		const view = renderExplorer();

		await userEvent.click(await screen.findByRole("button", { name: /^Staged/ }));
		expect(screen.getByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true");

		view.rerender(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<TooltipProvider><RemountingExplorer activeSession={otherSession} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(await screen.findByRole("button", { name: /^Unstaged/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "false");

		view.rerender(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<TooltipProvider><RemountingExplorer activeSession={session} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(await screen.findByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true");
	});

	it("retains each repository's scope and viewed records across switching and maximize/minimize remounts", async () => {
		mockRepositories();
		renderExplorer();
		await userEvent.click(await screen.findByRole("button", { name: /^Staged/ }));
		await userEvent.click(screen.getByRole("checkbox", { name: "Mark src/App.tsx as viewed" }));
		expect(screen.getByText("1 of 2 viewed")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("tab", { name: "11x" }));
		expect(await screen.findByRole("button", { name: /^Untracked/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("0 of 1 viewed")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("checkbox", { name: "Mark src/App.tsx as viewed" }));
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("tab", { name: "11x" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("button", { name: /^Untracked/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("1 of 1 viewed")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Return to panel" }));
		expect(await screen.findByRole("tab", { name: "11x" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByText("1 of 1 viewed")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("tab", { name: "alice" }));
		expect(await screen.findByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("1 of 2 viewed")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("tab", { name: "alice" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("1 of 2 viewed")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("tab", { name: "11x" }));
		await userEvent.click(screen.getByRole("button", { name: "Return to panel" }));
		expect(await screen.findByRole("tab", { name: "11x" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("button", { name: /^Untracked/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("1 of 1 viewed")).toBeInTheDocument();
	});

	it("restores separate commit selections for the main and sibling repository after remounts", async () => {
		mockRepositories();
		renderExplorer();
		await userEvent.click(await screen.findByRole("button", { name: /^Commits/ }));
		await userEvent.click(screen.getByRole("button", { name: /Previous work/ }));
		await userEvent.click(screen.getByRole("tab", { name: "11x" }));
		expect(await screen.findByRole("button", { name: /^Untracked/ })).toHaveAttribute("aria-pressed", "true");
		await userEvent.click(screen.getByRole("button", { name: /^Commits/ }));
		await userEvent.click(screen.getByRole("button", { name: /Sibling work/ }));
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("tab", { name: "11x" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("button", { name: /^Commits/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("9876543")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("tab", { name: "alice" }));
		await userEvent.click(screen.getByRole("button", { name: "Return to panel" }));
		expect(await screen.findByRole("tab", { name: "alice" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("button", { name: /^Commits/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("abcdef1")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("tab", { name: "11x" }));
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("tab", { name: "11x" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByText("9876543")).toBeInTheDocument();
		expect(useUiStore.getState().inspectorSessions[session.id].cloudReviewSelection).toEqual({
			"": { scope: "committed", commitSha: "abcdef123" },
			"11x": { scope: "committed", commitSha: "987654321" },
		});
	});

	it("isolates the active repository and review target between sessions through further remounts", async () => {
		mockRepositories();
		const otherSession = { ...session, id: "session-2" };
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = renderExplorer(session, queryClient);
		await userEvent.click(await screen.findByRole("tab", { name: "11x" }));
		await userEvent.click(await screen.findByRole("button", { name: /^Commits/ }));
		await userEvent.click(screen.getByRole("button", { name: /Sibling work/ }));
		const switchSession = (activeSession: WorkspaceSession) => view.rerender(
			<QueryClientProvider client={queryClient}><TooltipProvider><RemountingExplorer activeSession={activeSession} /></TooltipProvider></QueryClientProvider>,
		);
		switchSession(otherSession);
		expect(await screen.findByRole("tab", { name: "alice" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("button", { name: /^Unstaged/ })).toHaveAttribute("aria-pressed", "true");
		await userEvent.click(screen.getByRole("button", { name: /^Staged/ }));
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("tab", { name: "alice" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true");

		switchSession(session);
		expect(await screen.findByRole("tab", { name: "11x" })).toHaveAttribute("aria-selected", "true");
		expect(await screen.findByText("9876543")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Return to panel" }));
		expect(await screen.findByRole("tab", { name: "11x" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("button", { name: /^Commits/ })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("9876543")).toBeInTheDocument();

		switchSession(otherSession);
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("tab", { name: "alice" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("button", { name: /^Staged/ })).toHaveAttribute("aria-pressed", "true");
	});

	it.each(["empty scope", "missing commit"])("persists the fallback for a saved %s through another maximize/minimize remount", async (scenario) => {
		getWorkspaceReview.mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderExplorer(session, queryClient);
		if (scenario === "empty scope") {
			await userEvent.click(await screen.findByRole("button", { name: /^Staged/ }));
		} else {
			await userEvent.click(await screen.findByRole("button", { name: /^Commits/ }));
			await userEvent.click(screen.getByRole("button", { name: /Previous work/ }));
		}
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		const updated = mixedReview();
		updated.workspaceVersion = "v2";
		if (scenario === "empty scope") updated.sections.staged = [];
		else updated.commits = [];
		getWorkspaceReview.mockResolvedValue(updated);
		queryClient.setQueryData([...cloudWorkspaceReviewQueryKey("https://cloud.test", "org-1", session.id), "summary"], updated);
		await waitFor(() => expect(screen.getByRole("button", { name: /^Unstaged/ })).toHaveAttribute("aria-pressed", "true"));
		expect(useUiStore.getState().inspectorSessions[session.id].cloudReviewSelection?.[""]).toEqual({ scope: "unstaged" });
		await userEvent.click(screen.getByRole("button", { name: "Return to panel" }));
		expect(await screen.findByRole("button", { name: /^Unstaged/ })).toHaveAttribute("aria-pressed", "true");
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		expect(await screen.findByRole("button", { name: /^Unstaged/ })).toHaveAttribute("aria-pressed", "true");
		expect(useUiStore.getState().inspectorSessions[session.id].cloudReviewSelection?.[""]).toEqual({ scope: "unstaged" });
	});

	it("sends a comment to the session when the page brings no comments of its own", async () => {
		getWorkspaceReview.mockResolvedValue(mixedReview());
		getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		sendSessionMessage.mockReset().mockResolvedValue({});
		renderExplorer();
		await userEvent.click((await screen.findAllByRole("button", { name: "Add feedback" }))[0]);
		expect(await screen.findByPlaceholderText("Describe what the agent should change")).toHaveFocus();
		await userEvent.keyboard("Rename this file{Meta>}{Enter}{/Meta}");
		await waitFor(() => expect(sendSessionMessage).toHaveBeenCalledWith("org-1", "session-1", { text: expect.stringContaining("Rename this file") }));
	});

	it("reviews one repository at a time in a multi-repository session", async () => {
		const file = (path: string) => ({ path, status: "modified", additions: 1, deletions: 0, size: 10, binary: false, editable: true, fileFingerprint: path });
		const summary = (path: string, withRepositories: boolean) => ({
			workspaceVersion: "v1", files: [], truncated: false, commits: [], summary: { files: 1, additions: 1, deletions: 0 },
			sections: { staged: [], unstaged: [file(path)], untracked: [], committed: [] },
			...(withRepositories ? { repositories: [
				{ name: "11x", repository: "acme/11x", present: true },
				// Freestyle and Coder check the main repository out into a fixed folder.
				{ name: "repository", label: "alice", repository: "acme/alice", main: true, present: true },
				{ name: "voice-calling-ai", present: false },
			] } : {}),
		});
		getWorkspaceReview.mockReset().mockImplementation((_org: string, _session: string, options?: { repository?: string }) =>
			Promise.resolve(options?.repository === "11x" ? summary("server/main.go", false) : summary("src/App.tsx", true)));
		getWorkspaceReviewDiffs.mockReset().mockResolvedValue({ workspaceVersion: "v1", groups: [] });
		const onOpenFile = vi.fn();
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<TooltipProvider><CloudWorkspaceExplorer onOpenFile={onOpenFile} session={session} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(await screen.findByText("src/App.tsx")).toBeInTheDocument();
		const tabs = screen.getByRole("tablist", { name: "Repositories" });
		// The main repository comes first; a missing checkout cannot be picked.
		expect(within(tabs).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["alice", "11x", "voice-calling-ai"]);
		expect(within(tabs).getByRole("tab", { name: "voice-calling-ai" })).toBeDisabled();
		await userEvent.click(within(tabs).getByRole("tab", { name: "11x" }));
		expect(await screen.findByText("server/main.go")).toBeInTheDocument();
		expect(getWorkspaceReview).toHaveBeenCalledWith("org-1", "session-1", expect.objectContaining({ repository: "11x" }));
		expect(getWorkspaceReviewDiffs).toHaveBeenCalledWith("org-1", "session-1", expect.anything(), expect.objectContaining({ repository: "11x" }));
		// A sibling's file opens as ../<repository>/<path>.
		await userEvent.click(screen.getByRole("button", { name: "Open full file" }));
		expect(onOpenFile).toHaveBeenCalledWith("../11x/server/main.go", expect.anything());
	});

	describe("branch and PR review", () => {
		const tip = "3".repeat(40);
		const base = "8".repeat(40);
		const prUrl = "https://github.com/acme/app/pull/42";
		const prFile = changed("src/pr.ts");
		function mockViews() {
			getWorkspaceReview.mockResolvedValue(mixedReview());
			getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
			getWorkspaceBranches.mockReset().mockResolvedValue({
				supported: true, truncated: false, defaultBranch: "main",
				branches: [
					{ kind: "local", name: "ao/cloud", tipSha: "1".repeat(40), checkedOut: true, isDefault: false },
					{ kind: "pull_request", name: "fix/crash", tipSha: tip, checkedOut: false, isDefault: false, prNumber: 42, prUrl },
				],
			});
			getWorkspaceHistory.mockResolvedValue({
				view: { kind: "pull_request", name: "#42", tipSha: tip, baseSha: base, baseRef: "origin/main", rangeMode: "since_base" },
				commits: [{ sha: "c".repeat(40), subject: "Fix the crash", author: "Ada", timestamp: "2026-09-20T00:00:00Z", files: [prFile] }],
				commitsTruncated: false, rangeSummary: { files: 1, additions: 1, deletions: 0 },
			});
			getWorkspaceCommitSelection.mockResolvedValue({ tipSha: tip, baseSha: base, contiguous: true, combinable: true, files: [prFile], summary: { files: 1, additions: 1, deletions: 0 }, truncated: false });
		}

		it("keeps the review on the worktree with no branch menu when the worker predates views", async () => {
			getWorkspaceReview.mockResolvedValue(mixedReview());
			getWorkspaceReviewDiffs.mockResolvedValue({ workspaceVersion: "v1", groups: [] });
			renderExplorer();
			expect(await screen.findByRole("button", { name: /Staged/ })).toBeInTheDocument();
			await waitFor(() => expect(getWorkspaceBranches).toHaveBeenCalled());
			expect(screen.queryByRole("button", { name: /Branch to review/ })).not.toBeInTheDocument();
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		});

		it("reviews a PR picked from the branch menu through its view, and opens its files from it", async () => {
			mockViews();
			const onOpenFile = vi.fn();
			render(
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<TooltipProvider><CloudWorkspaceExplorer onOpenFile={onOpenFile} session={session} /></TooltipProvider>
				</QueryClientProvider>,
			);
			await userEvent.click(await screen.findByRole("button", { name: "Branch to review: ao/cloud" }));
			await userEvent.click(await screen.findByRole("menuitemradio", { name: /fix\/crash/ }));
			expect(await screen.findByRole("button", { name: "Changes to review: All commits" })).toBeInTheDocument();
			// Another branch has only commits: the worktree's scopes and the file tree step aside.
			expect(screen.queryByRole("button", { name: /Staged/ })).not.toBeInTheDocument();
			expect(screen.queryByRole("tab", { name: "Files" })).not.toBeInTheDocument();
			expect(await screen.findByText("src/pr.ts")).toBeInTheDocument();
			expect(getWorkspaceHistory).toHaveBeenCalledWith("org-1", "session-1", { prNumber: 42, sourceUrl: prUrl });
			await waitFor(() => expect(getWorkspaceReviewDiffs).toHaveBeenLastCalledWith("org-1", "session-1", expect.objectContaining({
				scope: "committed", paths: ["src/pr.ts"], prNumber: 42, sourceUrl: prUrl, expectedTipSha: tip, expectedBaseSha: base, workspaceVersion: undefined,
			})));
			await userEvent.click(screen.getByRole("button", { name: "Open full file" }));
			expect(onOpenFile).toHaveBeenCalledWith("src/pr.ts", expect.objectContaining({ mode: "file", source: expect.objectContaining({ kind: "snapshot", view: expect.objectContaining({ prNumber: 42 }) }) }));
			// Its viewed marks are kept apart from the worktree's.
			await userEvent.click(screen.getByRole("checkbox", { name: /src\/pr.ts/ }));
			expect(window.localStorage.getItem("ao.cloud.files.viewed.session-1.view:pr:42:all")).toContain("src/pr.ts");
		});

		it("keeps the branch menu reachable from the file tree of a worktree without changes", async () => {
			// All files was picked while the worktree had changes; once it has none,
			// the view tabs go, and the branch picker must not go with them.
			mockViews();
			getWorkspaceReview.mockResolvedValue({
				workspaceVersion: "v1", files: [], truncated: false, sections: { unstaged: [], staged: [], untracked: [], committed: [] }, commits: [],
				summary: { files: 0, additions: 0, deletions: 0 },
			});
			getWorkspaceReviewTree.mockResolvedValue({ path: "", truncated: false, entries: [{ name: "README.md", path: "README.md", type: "file", status: "unmodified", size: 5 }] });
			useUiStore.getState().setCloudReviewUi("session-1", undefined, { showChanges: false });
			renderExplorer();
			expect(await screen.findByRole("treeitem", { name: /README\.md/ })).toBeInTheDocument();
			expect(screen.queryByRole("tab", { name: "Files" })).not.toBeInTheDocument();
			await userEvent.click(await screen.findByRole("button", { name: "Branch to review: ao/cloud" }));
			await userEvent.click(await screen.findByRole("menuitemradio", { name: /fix\/crash/ }));
			expect(await screen.findByText("src/pr.ts")).toBeInTheDocument();
		});
	});
});

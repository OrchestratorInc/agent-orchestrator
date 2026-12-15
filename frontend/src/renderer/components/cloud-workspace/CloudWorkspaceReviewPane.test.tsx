// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError, type CloudCpClient, type CloudCpWorkspaceReviewFileSummary, type CloudCpWorkspaceReviewResponse } from "../../lib/cloud-cp";
import type { FilesReviewSelection } from "../../hooks/useFilesReviewSelection";
import { useUiStore } from "../../stores/ui-store";
import type { FileAnnotationModel } from "../WorkspaceDiffView";
import { TooltipProvider } from "../ui/tooltip";
import { CloudWorkspaceReviewPane } from "./CloudWorkspaceReviewPane";

vi.mock("./CloudDiffFile", () => ({ CloudDiffFile: ({ chatReferences, file, patch, split, surface, workspaceVersion }: { chatReferences?: boolean; file: CloudCpWorkspaceReviewFileSummary; patch: string; split: boolean; surface: string; workspaceVersion: string }) => <div data-chat={String(chatReferences)} data-patch={patch} data-split={String(split)} data-surface={surface} data-testid={`diff:${file.path}`} data-version={workspaceVersion} /> }));

const changed = (path: string): CloudCpWorkspaceReviewFileSummary => ({ path, status: "modified", additions: 2, deletions: 1, size: 20, binary: false, editable: true, fileFingerprint: `fp:${path}` });
const annotation: FileAnnotationModel = { targets: [], status: "idle", error: "", begin: vi.fn(), draftFor: () => "", statusFor: () => "idle", setDraft: vi.fn(), cancel: vi.fn(), submit: vi.fn() };

function data(): CloudCpWorkspaceReviewResponse {
	const unstaged = changed("src/App.tsx");
	const staged = changed("src/staged.ts");
	const untracked = { ...changed("notes.txt"), status: "untracked" as const };
	const committed = changed("src/old.ts");
	return {
		workspaceVersion: "v1", files: [unstaged, staged, untracked, committed], truncated: false,
		sections: { unstaged: [unstaged], staged: [staged], untracked: [untracked], committed: [committed] },
		commits: [{ sha: "abcdef123", subject: "Previous work", author: "Ada", timestamp: "2026-09-20T00:00:00Z", files: [committed] }],
		summary: { files: 4, additions: 8, deletions: 4 },
	};
}

function renderPane(client: CloudCpClient, props: Partial<React.ComponentProps<typeof CloudWorkspaceReviewPane>> = {}) {
	return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TooltipProvider><CloudWorkspaceReviewPane annotation={annotation} baseUrl="https://cloud.test" client={client} data={data()} filter="" onBrowseAll={vi.fn()} orgId="org-1" sessionId="session-1" split {...props} /></TooltipProvider></QueryClientProvider>);
}

const oneDiff = () => ({ getWorkspaceReviewDiffs: vi.fn().mockResolvedValue({ workspaceVersion: "v1", groups: [{ patch: "diff", truncated: false, includedPaths: ["src/App.tsx"], deferred: [], errors: [] }] }) }) as unknown as CloudCpClient;

describe("CloudWorkspaceReviewPane", () => {
	beforeEach(() => {
		window.localStorage.clear();
		useUiStore.setState({ inspectorSessions: {} });
	});

	it("starts with unstaged changes and switches across working and committed sources", async () => {
		const getWorkspaceReviewDiffs = vi.fn().mockResolvedValue({ workspaceVersion: "v1", groups: [{ patch: "diff", truncated: false, includedPaths: ["src/App.tsx"], deferred: [], errors: [] }] });
		renderPane({ getWorkspaceReviewDiffs } as unknown as CloudCpClient);
		expect(await screen.findByTestId("diff:src/App.tsx")).toHaveAttribute("data-split", "true");
		expect(getWorkspaceReviewDiffs).toHaveBeenCalledWith("org-1", "session-1", expect.objectContaining({ scope: "unstaged", paths: ["src/App.tsx"] }));
		await userEvent.click(screen.getByRole("button", { name: /Staged/ }));
		await waitFor(() => expect(getWorkspaceReviewDiffs).toHaveBeenLastCalledWith("org-1", "session-1", expect.objectContaining({ scope: "staged", paths: ["src/staged.ts"] })));
		await userEvent.click(screen.getByRole("button", { name: /Commits/ }));
		await userEvent.click(screen.getByRole("button", { name: /Previous work/ }));
		await waitFor(() => expect(getWorkspaceReviewDiffs).toHaveBeenLastCalledWith("org-1", "session-1", expect.objectContaining({ scope: "committed", commitSha: "abcdef123" })));
	});

	it("shows aggregate counts and persists viewed state", async () => {
		const getWorkspaceReviewDiffs = vi.fn().mockResolvedValue({ workspaceVersion: "v1", groups: [{ patch: "diff", truncated: false, includedPaths: ["src/App.tsx"], deferred: [], errors: [] }] });
		renderPane({ getWorkspaceReviewDiffs } as unknown as CloudCpClient);
		expect(await screen.findByText("+2")).toBeInTheDocument();
		expect(screen.getByText("−1")).toBeInTheDocument();
		expect(await screen.findByTestId("diff:src/App.tsx")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("checkbox", { name: /Mark src\/App\.tsx as viewed/ }));
		expect(screen.getByText("1 of 1 viewed")).toBeInTheDocument();
		expect(screen.queryByTestId("diff:src/App.tsx")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Expand src/App.tsx" })).toBeInTheDocument();
	});

	it("collapses files that were already marked viewed when the pane mounts", async () => {
		window.localStorage.setItem("ao.cloud.files.viewed.session-1.unstaged", JSON.stringify({ "src/App.tsx": "fp:src/App.tsx" }));
		const getWorkspaceReviewDiffs = vi.fn().mockResolvedValue({ workspaceVersion: "v1", groups: [{ patch: "diff", truncated: false, includedPaths: ["src/App.tsx"], deferred: [], errors: [] }] });
		renderPane({ getWorkspaceReviewDiffs } as unknown as CloudCpClient);
		expect(await screen.findByRole("checkbox", { name: /Mark src\/App\.tsx as not viewed/ })).toBeInTheDocument();
		expect(screen.getByText("1 of 1 viewed")).toBeInTheDocument();
		expect(screen.queryByTestId("diff:src/App.tsx")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Expand src/App.tsx" })).toBeInTheDocument();
	});

	// A whole-file comment opens under the file's header, as in a local review.
	it("opens a whole-file comment box under the file's header", async () => {
		const begin = vi.fn();
		const { rerender } = renderPane(oneDiff(), { annotation: { ...annotation, begin } });
		await screen.findByTestId("diff:src/App.tsx");
		await userEvent.click(screen.getByRole("button", { name: "Add feedback" }));
		expect(begin).toHaveBeenCalledWith(expect.objectContaining({ path: "src/App.tsx", side: "file", surface: "review", fileFingerprint: "fp:src/App.tsx" }));
		const open: FileAnnotationModel = { ...annotation, begin, targets: [{ path: "src/App.tsx", side: "file", scope: "unstaged", surface: "review" }] };
		rerender(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TooltipProvider><CloudWorkspaceReviewPane annotation={open} baseUrl="https://cloud.test" client={oneDiff()} data={data()} filter="" onBrowseAll={vi.fn()} orgId="org-1" sessionId="session-1" split /></TooltipProvider></QueryClientProvider>);
		expect(await screen.findByPlaceholderText("Describe what the agent should change")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Add feedback" })).toHaveAttribute("aria-pressed", "true");
	});

	it("leaves a whole-file comment opened in the focused tab to that tab", async () => {
		renderPane(oneDiff(), { annotation: { ...annotation, targets: [{ path: "src/App.tsx", side: "file", scope: "unstaged", surface: "focused" }] } });
		await screen.findByTestId("diff:src/App.tsx");
		expect(screen.queryByPlaceholderText("Describe what the agent should change")).not.toBeInTheDocument();
	});

	it("shows its diffs on the review surface, with Add to chat only for the main repository", async () => {
		const { unmount } = renderPane(oneDiff());
		expect(await screen.findByTestId("diff:src/App.tsx")).toHaveAttribute("data-surface", "review");
		expect(screen.getByTestId("diff:src/App.tsx")).toHaveAttribute("data-chat", "true");
		unmount();
		renderPane(oneDiff(), { repository: "api" });
		expect(await screen.findByTestId("diff:src/App.tsx")).toHaveAttribute("data-chat", "false");
	});

	describe("diff batches", () => {
		const part = (path: string, line: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;
		function twoFiles(version: string): CloudCpWorkspaceReviewResponse {
			const app = changed("src/App.tsx");
			const util = changed("src/util.ts");
			return { ...data(), workspaceVersion: version, files: [app, util], sections: { unstaged: [app, util], staged: [], untracked: [], committed: [] }, commits: [] };
		}
		const answer = (version: string, line: string) => ({ workspaceVersion: version, groups: [{ patch: part("src/App.tsx", line) + part("src/util.ts", line), truncated: false, includedPaths: ["src/App.tsx", "src/util.ts"], deferred: [], errors: [] }] });
		function pane(queryClient: QueryClient, client: CloudCpClient, summary: CloudCpWorkspaceReviewResponse, sessionId = "session-1") {
			return <QueryClientProvider client={queryClient}><TooltipProvider><CloudWorkspaceReviewPane annotation={annotation} baseUrl="https://cloud.test" client={client} data={summary} filter="" onBrowseAll={vi.fn()} orgId="org-1" ready sessionId={sessionId} split /></TooltipProvider></QueryClientProvider>;
		}

		// The shell keeps the pane mounted when it switches sessions.
		it("never shows another session's kept diff", async () => {
			const getWorkspaceReviewDiffs = vi.fn().mockResolvedValueOnce(answer("v1", "first")).mockReturnValueOnce(new Promise(() => undefined));
			const client = { getWorkspaceReviewDiffs } as unknown as CloudCpClient;
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const { rerender } = render(pane(queryClient, client, twoFiles("v1")));
			await screen.findByTestId("diff:src/App.tsx");
			rerender(pane(queryClient, client, twoFiles("v9"), "session-2"));
			await waitFor(() => expect(getWorkspaceReviewDiffs).toHaveBeenLastCalledWith("org-1", "session-2", expect.anything()));
			expect(screen.queryByTestId("diff:src/App.tsx")).not.toBeInTheDocument();
			expect(screen.getAllByText("Loading diff...").length).toBeGreaterThan(0);
		});

		// Each file's view parses what it is handed: the batch's whole patch made
		// every file parse every other file's diff too.
		it("hands each file only its own part of its batch's patch", async () => {
			renderPane({ getWorkspaceReviewDiffs: vi.fn().mockResolvedValue(answer("v1", "new")) } as unknown as CloudCpClient, { data: twoFiles("v1"), ready: true });
			expect(await screen.findByTestId("diff:src/App.tsx")).toHaveAttribute("data-patch", part("src/App.tsx", "new"));
			expect(screen.getByTestId("diff:src/util.ts")).toHaveAttribute("data-patch", part("src/util.ts", "new"));
		});

		it("keeps showing the diffs it has while the next version's batch loads", async () => {
			let answerNext: (value: unknown) => void = () => undefined;
			const getWorkspaceReviewDiffs = vi.fn()
				.mockResolvedValueOnce(answer("v1", "first"))
				.mockReturnValueOnce(new Promise((resolve) => { answerNext = resolve; }));
			const client = { getWorkspaceReviewDiffs } as unknown as CloudCpClient;
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const { rerender } = render(pane(queryClient, client, twoFiles("v1")));
			expect(await screen.findByTestId("diff:src/App.tsx")).toHaveAttribute("data-version", "v1");
			rerender(pane(queryClient, client, twoFiles("v2")));
			await waitFor(() => expect(getWorkspaceReviewDiffs).toHaveBeenCalledTimes(2));
			expect(getWorkspaceReviewDiffs).toHaveBeenLastCalledWith("org-1", "session-1", expect.objectContaining({ workspaceVersion: "v2" }));
			// The v1 diff, read at v1, stays while v2's is read.
			expect(screen.getByTestId("diff:src/App.tsx")).toHaveAttribute("data-patch", part("src/App.tsx", "first"));
			expect(screen.getByTestId("diff:src/App.tsx")).toHaveAttribute("data-version", "v1");
			expect(screen.queryByText("Loading diff...")).not.toBeInTheDocument();
			answerNext(answer("v2", "second"));
			await waitFor(() => expect(screen.getByTestId("diff:src/App.tsx")).toHaveAttribute("data-patch", part("src/App.tsx", "second")));
			expect(screen.getByTestId("diff:src/App.tsx")).toHaveAttribute("data-version", "v2");
		});

		it("drops the kept diffs of a batch that fails, and shows its error", async () => {
			const getWorkspaceReviewDiffs = vi.fn().mockResolvedValueOnce(answer("v1", "first")).mockRejectedValue(new CloudCpError("The worker failed.", { status: 422, code: "validation_error" }));
			const client = { getWorkspaceReviewDiffs } as unknown as CloudCpClient;
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const { rerender } = render(pane(queryClient, client, twoFiles("v1")));
			await screen.findByTestId("diff:src/App.tsx");
			rerender(pane(queryClient, client, twoFiles("v2")));
			expect(await screen.findByText("The worker failed.", undefined, { timeout: 5_000 })).toBeInTheDocument();
			expect(screen.queryByTestId("diff:src/App.tsx")).not.toBeInTheDocument();
		});

		it("drops a kept diff that the next version defers", async () => {
			const deferredNow = { workspaceVersion: "v2", groups: [{ patch: part("src/util.ts", "second"), truncated: false, includedPaths: ["src/util.ts"], deferred: [{ path: "src/App.tsx", reason: "too_large" }], errors: [] }] };
			const getWorkspaceReviewDiffs = vi.fn().mockResolvedValueOnce(answer("v1", "first")).mockResolvedValueOnce(deferredNow);
			const client = { getWorkspaceReviewDiffs } as unknown as CloudCpClient;
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const { rerender } = render(pane(queryClient, client, twoFiles("v1")));
			await screen.findByTestId("diff:src/App.tsx");
			rerender(pane(queryClient, client, twoFiles("v2")));
			await waitFor(() => expect(screen.getByTestId("diff:src/util.ts")).toHaveAttribute("data-version", "v2"));
			expect(screen.queryByTestId("diff:src/App.tsx")).not.toBeInTheDocument();
		});

		it("drops a kept diff for a file the next version no longer requests, so its Load diff shows", async () => {
			const getWorkspaceReviewDiffs = vi.fn().mockResolvedValueOnce(answer("v1", "first")).mockResolvedValueOnce({ workspaceVersion: "v2", groups: [{ patch: part("src/App.tsx", "second"), truncated: false, includedPaths: ["src/App.tsx"], deferred: [], errors: [] }] });
			const client = { getWorkspaceReviewDiffs } as unknown as CloudCpClient;
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const { rerender } = render(pane(queryClient, client, twoFiles("v1")));
			await screen.findByTestId("diff:src/util.ts");
			// The agent grows util.ts past the size diffed by default.
			const grown = twoFiles("v2");
			const util = { ...grown.files[1], size: 600 * 1024, fileFingerprint: "fp:grown" };
			rerender(pane(queryClient, client, { ...grown, files: [grown.files[0], util], sections: { ...grown.sections, unstaged: [grown.files[0], util] } }));
			await waitFor(() => expect(getWorkspaceReviewDiffs).toHaveBeenLastCalledWith("org-1", "session-1", expect.objectContaining({ workspaceVersion: "v2", paths: ["src/App.tsx"] })));
			await userEvent.click(await screen.findByRole("button", { name: "Expand src/util.ts" }));
			expect(screen.queryByTestId("diff:src/util.ts")).not.toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Load diff" })).toBeInTheDocument();
		});

		// A batch fenced by a version the agent has since changed answers 409
		// stale, which is not retried: the summary is read again at once.
		it("reads the summary again once when a batch is stale, and hides the error while it does", async () => {
			const stale = new CloudCpError("The workspace changed.", { status: 409, code: "WORKSPACE_SNAPSHOT_STALE" });
			const getWorkspaceReviewDiffs = vi.fn().mockRejectedValue(stale);
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const summaryKey = ["cloud-workspace-review", "https://cloud.test", "org-1", "session-1", "summary"];
			let answerSummary: (value: unknown) => void = () => undefined;
			const getSummary = vi.fn(() => new Promise((resolve) => { answerSummary = resolve; }));
			const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockImplementation(async (filters) => {
				// The summary's observer lives in the explorer; read it as it would.
				if (JSON.stringify(filters?.queryKey) === JSON.stringify(summaryKey)) void queryClient.fetchQuery({ queryKey: summaryKey, queryFn: getSummary });
			});
			render(pane(queryClient, { getWorkspaceReviewDiffs } as unknown as CloudCpClient, twoFiles("v1")));
			await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: summaryKey, exact: true }));
			await waitFor(() => expect(getSummary).toHaveBeenCalledTimes(1));
			expect(screen.queryByText("The workspace changed.")).not.toBeInTheDocument();
			// The summary still names v1: the error shows, and v1 is not asked again.
			answerSummary(twoFiles("v1"));
			expect(await screen.findByText("The workspace changed.")).toBeInTheDocument();
			expect(invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(summaryKey))).toHaveLength(1);
		});
	});

	describe("reviewing another branch or a PR", () => {
		const branchMenu = { trigger: { kind: "branch" as const, name: "feat/x" }, state: "ready" as const, rows: [], truncated: false, onSelect: vi.fn(), onRetry: vi.fn() };
		const changesMenu = { mode: "view" as const, value: { kind: "commits" as const, shas: ["a".repeat(40), "c".repeat(40)] }, scopes: [], onSelectScope: vi.fn(), commits: { state: "ready" as const, rows: [], truncated: false, onToggleAll: vi.fn(), onToggle: vi.fn(), onRetry: vi.fn() } };
		function review(target: Partial<FilesReviewSelection["target"]>): FilesReviewSelection {
			return {
				branchMenu, changesMenu, hasPullRequest: false, notice: "", sourcePending: false, retryTarget: vi.fn(), includeCommitsBetween: vi.fn(), showAllCommits: vi.fn(),
				target: { key: "branch:feat/x:all", branch: { kind: "branch", name: "feat/x" }, changes: { kind: "commits", shas: [] }, scope: "committed", selectionKey: "", openable: true, state: "ready", view: { branch: "feat/x", expectedTipSha: "t" }, ...target },
			};
		}

		it("explains picks that do not combine and offers the ways out", async () => {
			const selection = review({ state: "not_combinable", commitShas: ["a".repeat(40), "c".repeat(40)], conflict: { commitSha: "c".repeat(40), paths: ["x.ts"], reason: "conflict", subject: "Fix it" } });
			const getWorkspaceReviewDiffs = vi.fn();
			renderPane({ getWorkspaceReviewDiffs } as unknown as CloudCpClient, { review: selection });
			expect(screen.getByText(/"Fix it" depends on changes/)).toBeInTheDocument();
			await userEvent.click(screen.getByRole("button", { name: "Include commits in between" }));
			expect(selection.includeCommitsBetween).toHaveBeenCalled();
			// The worktree's scopes give way to the view's changes menu, and nothing is diffed yet.
			expect(screen.queryByRole("button", { name: /Staged/ })).not.toBeInTheDocument();
			expect(screen.getByRole("button", { name: /Changes to review/ })).toBeInTheDocument();
			expect(getWorkspaceReviewDiffs).not.toHaveBeenCalled();
		});

		it("reads the branch list again when a view's diff says its tip moved", async () => {
			const getWorkspaceReviewDiffs = vi.fn().mockRejectedValue(new CloudCpError("moved", { status: 409, code: "WORKSPACE_REF_MOVED" }));
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const invalidate = vi.spyOn(queryClient, "invalidateQueries");
			render(<QueryClientProvider client={queryClient}><TooltipProvider><CloudWorkspaceReviewPane annotation={annotation} baseUrl="https://cloud.test" client={{ getWorkspaceReviewDiffs } as unknown as CloudCpClient} data={data()} filter="" onBrowseAll={vi.fn()} orgId="org-1" review={review({ files: [changed("src/x.ts")] as unknown as FilesReviewSelection["target"]["files"] })} sessionId="session-1" split /></TooltipProvider></QueryClientProvider>);
			await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-workspace-review", "https://cloud.test", "org-1", "session-1", "branches"] }));
			expect(getWorkspaceReviewDiffs).toHaveBeenCalledWith("org-1", "session-1", expect.objectContaining({ scope: "committed", branch: "feat/x", expectedTipSha: "t", paths: ["src/x.ts"] }));
		});

		it("keeps the checked-out branch's picked commit while another branch is reviewed", async () => {
			// A view picks none of the checked-out branch's commits; that must not
			// read as a picked commit gone missing and reset the selection.
			useUiStore.getState().setCloudReviewSelection("session-1", undefined, { scope: "committed", commitSha: "abcdef123" });
			const getWorkspaceReviewDiffs = vi.fn().mockResolvedValue({ workspaceVersion: "w", groups: [] });
			renderPane({ getWorkspaceReviewDiffs } as unknown as CloudCpClient, { review: review({ files: [changed("src/x.ts")] as unknown as FilesReviewSelection["target"]["files"] }) });
			await waitFor(() => expect(getWorkspaceReviewDiffs).toHaveBeenCalled());
			expect(useUiStore.getState().inspectorSessions["session-1"]?.cloudReviewSelection?.[""]).toEqual({ scope: "committed", commitSha: "abcdef123" });
		});
	});
});

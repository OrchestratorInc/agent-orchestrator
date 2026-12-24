import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewTarget, WorkspaceFileSummary } from "../../hooks/useSessionWorkspaceFiles";
import { subscribeChatComposerText } from "../../lib/chat-context-bus";
import { resetDiffViewOptionsForTests, setDiffViewOption } from "../../lib/diff-view-options";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import type { FileAnnotationModel } from "../WorkspaceDiffView";
import { TooltipProvider } from "../ui/tooltip";
import { WorkspaceReviewPane } from "./WorkspaceReviewPane";

const { getMock, postMock, scrollToMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn(), scrollToMock: vi.fn() }));

vi.mock("../../lib/api-client", () => ({
	apiClient: { POST: postMock, GET: getMock },
	apiErrorMessage: (error: unknown, fallback = "Request failed") => error instanceof Error ? error.message : fallback,
	getApiBaseUrl: () => "",
}));
vi.mock("../../lib/host-clients", async (importOriginal) => ({
	...await importOriginal<typeof import("../../lib/host-clients")>(),
	clientForSessionHost: () => ({ GET: getMock, POST: postMock }),
}));
vi.mock("@pierre/diffs", () => ({
	hydratePartialDiff: (_mode: string, fileDiff: object) => fileDiff,
	// New lines 10–15 and old lines 10–14, of which 12 is deleted.
	parsePatchFiles: (patch: string) => patch ? [{ files: [{
		name: "main.go", type: "change", isPartial: true, deletionLines: [], additionLines: [patch],
		hunks: [{ additionStart: 10, additionCount: 6, deletionStart: 10, deletionCount: 5, hunkContent: [{ type: "context", lines: 2 }, { type: "change", deletions: 1, additions: 2 }, { type: "context", lines: 3 }] }],
	}] }] : [],
}));
vi.mock("@pierre/diffs/react", () => ({
	CodeView: ({ items, options, ref, renderAnnotation, renderCustomHeader, renderCodeViewFooter }: {
		ref?: { current: unknown };
		items: Array<{ id: string; fileDiff?: unknown; annotations?: Array<{ lineNumber: number; side: string }> }>;
		options: Record<string, unknown>;
		renderAnnotation?: (annotation: { lineNumber: number; side: string }, fileDiff: unknown, item: { id: string }) => ReactNode;
		renderCodeViewFooter?: () => ReactNode;
		renderCustomHeader: (item: { id: string }) => ReactNode;
	}) => {
		if (ref) ref.current = { scrollTo: scrollToMock };
		return (
			<div data-indicators={String(options.diffIndicators)} data-overflow={String(options.overflow)} data-testid="code-view" data-words={String(options.lineDiffType)}>
				{items.map((item) => (
					<div key={item.id}>
						{renderCustomHeader(item)}
						{item.annotations?.map((entry) => <div data-testid={`line-${entry.side}-${entry.lineNumber}`} key={`${entry.side}:${entry.lineNumber}`}>{renderAnnotation?.(entry, item.fileDiff, item)}</div>)}
					</div>
				))}
				{renderCodeViewFooter?.()}
			</div>
		);
	},
}));

const PR_URL = "https://github.com/o/r/pull/1";
const comment = (id: string, body: string) => ({ id, author: "sample-reviewer-a", isBot: false, body, url: `${PR_URL}#discussion_r${id}`, createdAt: "2026-11-25T10:00:00Z" });
const THREADS = [
	{ id: "NEW", path: "main.go", line: 13, resolved: false, comments: [comment("1", "Trim this first")] },
	{ id: "OLD", path: "main.go", line: 12, side: "LEFT", resolved: false, comments: [comment("2", "Still printed elsewhere?")] },
	{ id: "FAR", path: "main.go", line: 400, resolved: false, comments: [comment("3", "Outside the shown lines")] },
	{ id: "DONE", path: "main.go", line: 14, resolved: true, comments: [comment("4", "Already settled")] },
];
const FILE = { path: "main.go", status: "modified", additions: 2, deletions: 1, size: 20, binary: false, editable: true, fileFingerprint: "f1" } as WorkspaceFileSummary;
const target = (over: Partial<ReviewTarget> = {}): ReviewTarget => ({ key: "t", branch: { kind: "checked_out" }, changes: { kind: "commits", shas: [] }, scope: "committed", selectionKey: "", openable: true, state: "ready", files: [FILE], workspaceVersion: "v1", ...over });
const session = { id: "sess-1", mode: "chat", branchState: { head: "head" } } as unknown as WorkspaceSession;
const annotation = (): FileAnnotationModel => ({ targets: [], status: "idle", error: "", begin: vi.fn(), draftFor: () => "", statusFor: () => "idle", setDraft: vi.fn(), cancel: vi.fn(), submit: vi.fn() });

let headSha = "head";
let patch = "diff --git a/main.go b/main.go\n";
function show(props: Partial<Parameters<typeof WorkspaceReviewPane>[0]> = {}) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const ui = (extra: Partial<Parameters<typeof WorkspaceReviewPane>[0]> = {}) => (
		<QueryClientProvider client={client}><TooltipProvider>
			<WorkspaceReviewPane annotation={annotation()} filter="" session={session} sessionId="sess-1" split={false} target={target()} {...props} {...extra} />
		</TooltipProvider></QueryClientProvider>
	);
	const view = render(ui());
	return { again: (extra: Partial<Parameters<typeof WorkspaceReviewPane>[0]>) => view.rerender(ui(extra)) };
}
const posts = (path: string) => postMock.mock.calls.filter(([called]) => called === path).map(([, options]) => options);

describe("WorkspaceReviewPane with the PR view on", () => {
	beforeEach(() => {
		window.localStorage.clear();
		resetDiffViewOptionsForTests();
		useUiStore.setState({ developerMode: true, prView: true });
		headSha = "head";
		patch = "diff --git a/main.go b/main.go\n";
		scrollToMock.mockReset();
		getMock.mockReset().mockImplementation(async (path: string) => path.endsWith("/pr")
			? { data: { sessionId: "sess-1", prs: [{ url: PR_URL, number: 1, provider: "github", state: "open", headSha, review: {}, reviewObservedAt: "2026-11-25T10:00:00Z", threads: THREADS }] } }
			: { data: {} });
		postMock.mockReset().mockImplementation(async (path: string) => path.endsWith("/workspace/diffs")
			? { data: { sessionId: "sess-1", workspaceVersion: "v1", groups: [{ repository: "", patch, truncated: false, includedPaths: ["main.go"], deferred: [] }] } }
			: { data: {} });
	});

	it("draws open threads on their own lines and sides, and nothing it can't place", async () => {
		show();
		expect(within(await screen.findByTestId("line-additions-13")).getByText("Trim this first")).toBeInTheDocument();
		expect(within(screen.getByTestId("line-deletions-12")).getByText("Still printed elsewhere?")).toBeInTheDocument();
		expect(screen.queryByTestId("line-additions-400")).toBeNull();
		expect(screen.queryByText("Already settled")).toBeNull();
		act(() => setDiffViewOption("resolvedComments", true));
		expect(await screen.findByText("Already settled")).toBeInTheDocument();
	});

	it("shows only its own PR's threads when it reviews one PR that shares its head with another", async () => {
		const other = "https://github.com/o/r/pull/2";
		const pr = (url: string, number: number, threads: unknown[]) => ({ url, number, provider: "github", state: "open", headSha, review: {}, reviewObservedAt: "2026-11-25T10:00:00Z", threads });
		getMock.mockImplementation(async (path: string) => path.endsWith("/pr")
			? { data: { sessionId: "sess-1", prs: [pr(PR_URL, 1, THREADS), pr(other, 2, [{ id: "OTHER", path: "main.go", line: 15, resolved: false, comments: [comment("9", "From the other PR")] }])] } }
			: { data: {} });
		const view = show({ prUrl: PR_URL });
		expect(within(await screen.findByTestId("line-additions-13")).getByText("Trim this first")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "3 open comments" })).toBeInTheDocument();
		expect(screen.queryByText("From the other PR")).toBeNull();
		// The Files panel's review still shows every session PR's threads.
		view.again({ prUrl: undefined });
		expect(await screen.findByRole("button", { name: "4 open comments" })).toBeInTheDocument();
		expect(within(screen.getByTestId("line-additions-15")).getByText("From the other PR")).toBeInTheDocument();
	});

	it("draws none while the PR's head is another commit, but still lists them", async () => {
		headSha = "older";
		show();
		expect(await screen.findByRole("button", { name: "3 open comments" })).toBeInTheDocument();
		expect(await screen.findByTestId("code-view")).toBeInTheDocument();
		expect(screen.queryByTestId("diff-thread")).toBeNull();
	});

	it("draws none on uncommitted changes, and a picked one asks for the commits", async () => {
		const onShowAllCommits = vi.fn();
		const view = show({ onShowAllCommits, target: target({ key: "wip", changes: { kind: "uncommitted" }, scope: "uncommitted" }) });
		await userEvent.click(await screen.findByRole("button", { name: "3 open comments" }));
		await userEvent.click(screen.getByRole("menuitem", { name: /Trim this first/ }));
		expect(screen.queryByTestId("diff-thread")).toBeNull();
		expect(onShowAllCommits).toHaveBeenCalledOnce();
		view.again({ onShowAllCommits, target: target() });
		await waitFor(() => expect(scrollToMock).toHaveBeenLastCalledWith(expect.objectContaining({ type: "line", lineNumber: 13, side: "additions" })));
	});

	it("opens a thread it can't place on GitHub", async () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		show();
		await screen.findByTestId("line-additions-13");
		await userEvent.click(screen.getByRole("button", { name: "3 open comments" }));
		const item = screen.getByRole("menuitem", { name: /Outside the shown lines/ });
		expect(within(item).getByText("Not in this view")).toBeInTheDocument();
		await userEvent.click(item);
		expect(open).toHaveBeenCalledWith(`${PR_URL}/files#r3`, "_blank", "noopener,noreferrer");
		open.mockRestore();
	});

	it("brings a thread asked for by View in diff into view once", async () => {
		const onThreadRequestHandled = vi.fn();
		show({ onThreadRequestHandled, threadRequest: { threadId: "OLD", key: 1 } });
		await waitFor(() => expect(scrollToMock).toHaveBeenLastCalledWith(expect.objectContaining({ type: "line", lineNumber: 12, side: "deletions" })));
		expect(onThreadRequestHandled).toHaveBeenCalledOnce();
	});

	it("hands a View in diff request back when it can't show the thread", async () => {
		// Resolved and hidden, then off the lines the diff shows: the caller opens the file at the line instead.
		for (const [threadId, key] of [["DONE", 1], ["FAR", 2]] as const) {
			const onThreadRequestHandled = vi.fn();
			const onThreadRequestMissed = vi.fn();
			const { again } = show({ onThreadRequestHandled, onThreadRequestMissed, threadRequest: { threadId, key } });
			await waitFor(() => expect(onThreadRequestMissed).toHaveBeenCalledWith(key));
			expect(onThreadRequestMissed).toHaveBeenCalledOnce();
			expect(onThreadRequestHandled).toHaveBeenCalledOnce();
			again({ onThreadRequestHandled, onThreadRequestMissed, threadRequest: { threadId, key } });
			expect(onThreadRequestMissed).toHaveBeenCalledOnce();
			cleanup();
		}
	});

	it("keeps a View in diff request while the PR's reviews were never fetched, then hands it back", async () => {
		// Its threads aren't listed yet, so the one asked for may still come; reviews
		// that never arrive must not hold the request forever.
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			getMock.mockImplementation(async (path: string) => path.endsWith("/pr")
				? { data: { sessionId: "sess-1", prs: [{ url: PR_URL, number: 1, provider: "github", state: "open", headSha, review: {}, reviewObservedAt: "0001-01-01T00:00:00Z", threads: [] }] } }
				: { data: {} });
			const onThreadRequestHandled = vi.fn();
			const onThreadRequestMissed = vi.fn();
			show({ onThreadRequestHandled, onThreadRequestMissed, threadRequest: { threadId: "NEW", key: 1 } });
			await screen.findByTestId("code-view");
			await act(async () => { await vi.advanceTimersByTimeAsync(50); });
			expect(onThreadRequestMissed).not.toHaveBeenCalled();
			await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
			expect(onThreadRequestMissed).toHaveBeenCalledWith(1);
			expect(onThreadRequestMissed).toHaveBeenCalledOnce();
			expect(onThreadRequestHandled).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it("hands every View in diff request back with the PR view off", async () => {
		useUiStore.setState({ developerMode: true, prView: false });
		const onThreadRequestMissed = vi.fn();
		show({ onThreadRequestMissed, threadRequest: { threadId: "NEW", key: 7 } });
		await waitFor(() => expect(onThreadRequestMissed).toHaveBeenCalledWith(7));
		expect(scrollToMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "line", lineNumber: 13 }));
	});

	it("keeps an in-flight reply disabled across filtering, then allows a failed reply to be retried", async () => {
		const view = show();
		const card = within(await screen.findByTestId("line-additions-13"));
		await userEvent.click(card.getByRole("button", { name: /^Show comment from sample-reviewer-a/ }));
		await userEvent.click(card.getByRole("button", { name: "Reply" }));
		await userEvent.type(card.getByRole("textbox"), "On it");
		const first = Promise.withResolvers<{ error: Error }>();
		postMock.mockImplementationOnce(() => first.promise);
		await userEvent.click(card.getByRole("button", { name: "Reply" }));
		const submitted = expect.objectContaining({ body: { prUrl: PR_URL, body: "On it", threadId: "NEW" } });
		await waitFor(() => expect(posts("/api/v1/prs/{id}/comments")).toEqual([submitted]));

		view.again({ filter: "notes.txt" });
		expect(screen.queryByTestId("line-additions-13")).toBeNull();
		view.again({ filter: "" });
		const reopened = within(await screen.findByTestId("line-additions-13"));
		const sending = reopened.getByRole("button", { name: "Sending" });
		expect(reopened.getByRole("textbox")).toHaveValue("On it");
		expect(sending).toBeDisabled();
		await userEvent.click(sending);
		expect(posts("/api/v1/prs/{id}/comments")).toEqual([submitted]);

		first.resolve({ error: new Error("Post failed") });
		await waitFor(() => expect(reopened.getByRole("button", { name: "Reply" })).toBeEnabled());
		expect(reopened.getByRole("textbox")).toHaveValue("On it");
		await userEvent.click(reopened.getByRole("button", { name: "Reply" }));
		await waitFor(() => expect(posts("/api/v1/prs/{id}/comments")).toEqual([submitted, submitted]));
		await waitFor(() => expect(reopened.queryByRole("textbox")).toBeNull());
	});

	it("resolves in place, folding the card to a resolved row and dropping the count", async () => {
		show();
		const card = within(await screen.findByTestId("line-additions-13"));
		await userEvent.click(card.getByRole("button", { name: /^Show comment from sample-reviewer-a/ }));
		await userEvent.click(card.getByRole("button", { name: "Resolve" }));
		await waitFor(() => expect(card.getByTestId("diff-thread")).toHaveAttribute("data-state", "folded"));
		expect(card.getByText("Resolved")).toBeInTheDocument();
		expect(posts("/api/v1/sessions/{sessionId}/reviews/comments/resolve")[0]).toMatchObject({ body: { pullRequestUrl: PR_URL, commentUrl: `${PR_URL}#discussion_r1` } });
		expect(screen.getByRole("button", { name: "2 open comments" })).toBeInTheDocument();
	});

	it("quotes the thread into the chat once, with no Send to agent on the card", async () => {
		const quoted: string[] = [];
		const stop = subscribeChatComposerText(session.id, (text) => { quoted.push(text); });
		try {
			show();
			const card = within(await screen.findByTestId("line-additions-13"));
			await userEvent.click(card.getByRole("button", { name: /^Show comment from sample-reviewer-a/ }));
			expect(card.queryByRole("button", { name: "Send to agent" })).toBeNull();
			await userEvent.click(card.getByRole("button", { name: "Add to chat" }));
			expect(quoted).toHaveLength(1);
			expect(quoted[0]).toContain("Trim this first");
			expect(card.getByRole("button", { name: "Added to chat" })).toBeDisabled();
		} finally {
			stop();
		}
	});

	it("starts each thread folded to one row, opens it, and steps to the thread before", async () => {
		show();
		const card = within(await screen.findByTestId("line-additions-13"));
		expect(card.getByTestId("diff-thread")).toHaveAttribute("data-state", "folded");
		expect(card.queryByRole("button", { name: "Reply" })).toBeNull();
		await userEvent.click(card.getByRole("button", { name: /^Show comment from sample-reviewer-a/ }));
		expect(card.getByTestId("diff-thread")).toHaveAttribute("data-state", "open");
		expect(card.getByRole("button", { name: "Next comment" })).toBeDisabled();
		await userEvent.click(card.getByRole("button", { name: "Previous comment" }));
		await waitFor(() => expect(scrollToMock).toHaveBeenLastCalledWith(expect.objectContaining({ type: "line", lineNumber: 12, side: "deletions" })));
		await waitFor(() => expect(within(screen.getByTestId("line-deletions-12")).getByTestId("diff-thread")).toHaveAttribute("data-state", "open"));
		await userEvent.click(card.getByRole("button", { name: "Actions for Review comment on main.go:13" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Fold comment" }));
		expect(card.getByTestId("diff-thread")).toHaveAttribute("data-state", "folded");
	});

	it("follows the view options", async () => {
		show();
		const view = await screen.findByTestId("code-view");
		expect([view.dataset.indicators, view.dataset.overflow, view.dataset.words]).toEqual(["bars", "scroll", "word-alt"]);
		act(() => { setDiffViewOption("wrap", true); setDiffViewOption("words", false); });
		expect([view.dataset.overflow, view.dataset.words]).toEqual(["wrap", "none"]);
	});

	it("asks git to leave whitespace out, and says when a file has nothing else", async () => {
		show();
		await screen.findByTestId("code-view");
		expect(posts("/api/v1/sessions/{sessionId}/workspace/diffs")[0].body.ignoreWhitespace).toBe(false);
		patch = "";
		act(() => setDiffViewOption("ignoreWhitespace", true));
		expect(await screen.findByText("Only whitespace changed.")).toBeInTheDocument();
		expect(posts("/api/v1/sessions/{sessionId}/workspace/diffs").at(-1).body.ignoreWhitespace).toBe(true);
		patch = "diff --git a/main.go b/main.go\n";
		await userEvent.click(screen.getByRole("button", { name: "Show whitespace changes" }));
		await waitFor(() => expect(screen.queryByText("Only whitespace changed.")).toBeNull());
	});

	it("counts viewed files and opens a list of them", async () => {
		show();
		const bar = within(await screen.findByTestId("review-summary"));
		await userEvent.click(bar.getByRole("button", { name: "0 of 1 viewed" }));
		const list = within(bar.getByRole("list", { name: "Changed files" }));
		await userEvent.click(list.getByRole("checkbox"));
		expect(bar.getByRole("button", { name: "1 of 1 viewed" })).toBeInTheDocument();
		await userEvent.click(list.getByTitle("main.go"));
		await waitFor(() => expect(scrollToMock).toHaveBeenCalledWith(expect.objectContaining({ type: "item" })));
	});

	it("folds a file's actions into one menu", async () => {
		const onOpenFile = vi.fn();
		show({ onOpenFile });
		await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Edit file", "Open full file", "Open diff in center", "Add feedback"]);
	});

	it("is the classic review with the PR view off", async () => {
		useUiStore.setState({ prView: false });
		act(() => { setDiffViewOption("ignoreWhitespace", true); setDiffViewOption("words", false); });
		show();
		const view = await screen.findByTestId("code-view");
		expect([view.dataset.indicators, view.dataset.overflow, view.dataset.words]).toEqual(["classic", "wrap", "word-alt"]);
		expect(posts("/api/v1/sessions/{sessionId}/workspace/diffs")[0].body.ignoreWhitespace).toBe(false);
		expect(screen.queryByTestId("review-summary")).toBeNull();
		expect(screen.queryByTestId("diff-thread")).toBeNull();
		expect(getMock.mock.calls.some(([path]) => String(path).endsWith("/pr"))).toBe(false);
	});
});

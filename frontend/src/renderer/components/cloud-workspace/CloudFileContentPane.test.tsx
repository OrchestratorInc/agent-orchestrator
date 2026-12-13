// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { CloudCpClient } from "../../lib/cloud-cp";
import type { CloudErrorCopy } from "../../lib/cloud-error-copy";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { FileAnnotationModel } from "../WorkspaceDiffView";
import { TooltipProvider } from "../ui/tooltip";
import { cloudWorkspaceReviewFileQueryOptions } from "../../hooks/useCloudWorkspaceReview";
import { CloudFileContentPane } from "./CloudFileContentPane";

vi.mock("../ReadOnlyFileView", () => ({ ReadOnlyFileView: ({ annotationRange, chatReferences, commitSha, detail, editing, onEditChange, source }: { annotationRange?: { line: number }; chatReferences?: boolean; commitSha?: string; detail: { content: string }; editing: boolean; onEditChange?: (value: string) => void; source?: { kind: string } }) => editing ? <textarea aria-label="editor" defaultValue={detail.content} onChange={(event) => onEditChange?.(event.target.value)} /> : <pre data-chat={String(chatReferences)} data-commit={commitSha ?? ""} data-range={annotationRange?.line ?? ""} data-source={source?.kind ?? ""}>{detail.content}</pre> }));
vi.mock("./CloudDiffFile", () => ({ CloudDiffFile: ({ annotationRange, chatReferences, commitSha, source, surface, view }: { annotationRange?: { line: number }; chatReferences?: boolean; commitSha?: string; source?: { kind: string }; surface: string; view?: { branch?: string; prNumber?: number } }) => <div data-chat={String(chatReferences)} data-commit={commitSha ?? ""} data-range={annotationRange?.line ?? ""} data-source={source?.kind ?? ""} data-surface={surface} data-testid="cloud-diff" data-view={view?.branch ?? view?.prNumber ?? ""} /> }));
vi.mock("../markdown/MarkdownFileView", () => ({ MarkdownFileView: ({ content }: { content: string }) => <article>{content}</article> }));

const annotation: FileAnnotationModel = { targets: [], status: "idle", error: "", begin: vi.fn(), draftFor: () => "", statusFor: () => "idle", setDraft: vi.fn(), cancel: vi.fn(), submit: vi.fn() };
const detail = { path: "README.md", status: "modified" as const, additions: 1, deletions: 1, size: 8, binary: false, editable: true, fileFingerprint: "fp-1", deleted: false, content: "# Hello", contentTruncated: false, diff: "diff", diffTruncated: false, workspaceVersion: "v1" };

function renderPane(client: CloudCpClient, props: Partial<React.ComponentProps<typeof CloudFileContentPane>> = {}, queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	return render(<QueryClientProvider client={queryClient}><TooltipProvider><CloudFileContentPane annotation={annotation} baseUrl="https://cloud.test" client={client} orgId="org-1" path="README.md" sessionId="session-1" split={false} {...props} /></TooltipProvider></QueryClientProvider>);
}

describe("CloudFileContentPane", () => {
	it("switches between diff, complete file, and rendered Markdown", async () => {
		const client = { getWorkspaceReviewFile: vi.fn().mockResolvedValue(detail) } as unknown as CloudCpClient;
		renderPane(client);
		expect(await screen.findByTestId("cloud-diff")).toBeInTheDocument();
		// Its comment boxes stay apart from the review pane's.
		expect(screen.getByTestId("cloud-diff")).toHaveAttribute("data-surface", "focused");
		expect(screen.getByTestId("cloud-diff")).toHaveAttribute("data-chat", "true");
		await userEvent.click(screen.getByRole("tab", { name: "File" }));
		expect(screen.getByText("# Hello")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("tab", { name: "Rich preview" }));
		expect(screen.getByRole("article")).toHaveTextContent("# Hello");
	});

	// A review thread on a line no hunk shows would never be found in the diff.
	it("opens a line outside the diff's hunks in the file view, and one inside in the diff", async () => {
		const patch = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1,1 +1,1 @@\n-# Hi\n+# Hello\n";
		const client = { getWorkspaceReviewFile: vi.fn().mockResolvedValue({ ...detail, diff: patch }) } as unknown as CloudCpClient;
		const outside = renderPane(client, { initialMode: "diff", initialLine: 40, initialRequestKey: 1 });
		expect(await screen.findByText("# Hello")).toBeInTheDocument();
		expect(screen.queryByTestId("cloud-diff")).not.toBeInTheDocument();
		outside.unmount();
		renderPane(client, { initialMode: "diff", initialLine: 1, initialRequestKey: 2 });
		expect(await screen.findByTestId("cloud-diff")).toBeInTheDocument();
	});

	it("asks for a wake while paused only when the File view needs a revision it has not read", () => {
		const client = { getWorkspaceReviewFile: vi.fn(), getWorkspaceReviewRevision: vi.fn() } as unknown as CloudCpClient;
		const cached = (fileDetail: typeof detail) => {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			queryClient.setQueryData(cloudWorkspaceReviewFileQueryOptions({ client, baseUrl: "https://cloud.test", orgId: "org-1", sessionId: "session-1", path: "README.md", scope: "combined" }).queryKey, fileDetail);
			return queryClient;
		};
		const complete = vi.fn();
		const view = renderPane(client, { initialMode: "file", onNeedsData: complete, ready: false }, cached(detail));
		expect(screen.getByText("# Hello")).toBeInTheDocument();
		expect(complete).not.toHaveBeenCalled();
		view.unmount();
		const deleted = vi.fn();
		renderPane(client, { initialMode: "file", onNeedsData: deleted, ready: false }, cached({ ...detail, deleted: true, content: "" }));
		expect(deleted).toHaveBeenCalled();
	});

	it("saves edits with the current fingerprint and reports dirty state", async () => {
		const updateWorkspaceReviewFile = vi.fn().mockResolvedValue({ ...detail, content: "# Changed", fileFingerprint: "fp-2" });
		const client = { getWorkspaceReviewFile: vi.fn().mockResolvedValue(detail), updateWorkspaceReviewFile } as unknown as CloudCpClient;
		const onDirtyChange = vi.fn();
		renderPane(client, { initialMode: "file", onDirtyChange });
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		const editor = screen.getByRole("textbox", { name: "Edit README.md" }).querySelector<HTMLElement>(".cm-content");
		expect(editor).toBeInTheDocument();
		await userEvent.click(editor!);
		await userEvent.keyboard("{Control>}a{/Control}# Changed");
		await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(updateWorkspaceReviewFile).toHaveBeenCalledWith("org-1", "session-1", { path: "README.md", content: "# Changed", expectedFileFingerprint: "fp-1" }));
	});

	it("saves only the file on screen when ⌘S is pressed with several Cloud file tabs kept open", async () => {
		// The session view keeps every open Cloud file tab mounted, hidden behind
		// the one on screen; ⌘S must not also save an edit in a hidden tab.
		const file = (path: string) => ({ ...detail, path, content: `old ${path}`, fileFingerprint: `fp-${path}` });
		const getWorkspaceReviewFile = vi.fn(async (_org: string, _session: string, query: { path: string }) => file(query.path));
		const updateWorkspaceReviewFile = vi.fn(async (_org: string, _session: string, body: { path: string }) => file(body.path));
		const client = { getWorkspaceReviewFile, updateWorkspaceReviewFile } as unknown as CloudCpClient;
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TooltipProvider>
			<div data-testid="shown"><CloudFileContentPane active annotation={annotation} baseUrl="https://cloud.test" client={client} initialMode="file" orgId="org-1" path="a.ts" sessionId="session-1" split={false} /></div>
			<div data-testid="hidden"><CloudFileContentPane active={false} annotation={annotation} baseUrl="https://cloud.test" client={client} initialMode="file" orgId="org-1" path="b.ts" sessionId="session-1" split={false} /></div>
		</TooltipProvider></QueryClientProvider>);
		for (const id of ["hidden", "shown"]) {
			const pane = screen.getByTestId(id);
			await userEvent.click(await within(pane).findByRole("button", { name: "Edit file" }));
			await userEvent.type(within(pane).getByRole("textbox", { name: "editor" }), " edited");
		}
		await userEvent.keyboard("{Control>}s{/Control}");
		await waitFor(() => expect(updateWorkspaceReviewFile).toHaveBeenCalledWith("org-1", "session-1", expect.objectContaining({ path: "a.ts" })));
		expect(updateWorkspaceReviewFile).toHaveBeenCalledTimes(1);
	});

	it("leaves line feedback to the file renderer instead of opening a second header composer", async () => {
		const client = { getWorkspaceReviewFile: vi.fn().mockResolvedValue(detail) } as unknown as CloudCpClient;
		const lineAnnotation: FileAnnotationModel = {
			...annotation,
			targets: [{
				path: "README.md",
				side: "file",
				line: 2,
				lineKind: "context",
				lineText: "Hello",
				scope: "combined",
				surface: "focused",
			}],
		};
		renderPane(client, { annotation: lineAnnotation, initialMode: "file" });
		await screen.findByText("# Hello");
		expect(screen.queryByRole("textbox", { name: /feedback/i })).not.toBeInTheDocument();
	});

	it("reads another branch's file from its view, read-only, and hands the view to the diff", async () => {
		const getWorkspaceReviewFile = vi.fn().mockResolvedValue({ ...detail, editable: false, historical: true });
		const view = { branch: "feat/x", expectedTipSha: "a".repeat(40), commitShas: ["c".repeat(40)] };
		const source = { kind: "snapshot" as const, view: { branch: "feat/x" }, commitShas: view.commitShas, label: "feat/x" };
		renderPane({ getWorkspaceReviewFile } as unknown as CloudCpClient, { commitSha: "ignored", scope: "unstaged", source, view });
		expect(await screen.findByTestId("cloud-diff")).toHaveAttribute("data-view", "feat/x");
		expect(screen.getByTestId("cloud-diff")).toHaveAttribute("data-source", "snapshot");
		expect(screen.getByTestId("cloud-diff")).toHaveAttribute("data-commit", "");
		expect(getWorkspaceReviewFile).toHaveBeenCalledWith("org-1", "session-1", { path: "README.md", scope: "committed", commitSha: undefined, ...view, prNumber: undefined, sourceUrl: undefined, expectedBaseSha: undefined });
		expect(screen.getByRole("button", { name: "Edit file" })).toBeDisabled();
	});

	it("reveals a chat reference's lines in the diff and the complete file, keeping the commit it came from", async () => {
		const client = { getWorkspaceReviewFile: vi.fn().mockResolvedValue(detail) } as unknown as CloudCpClient;
		const annotationRange = { line: 3, endLine: 4, side: "new" as const, lines: [], requestKey: 7 };
		renderPane(client, { annotationRange, commitSha: "abc", scope: "committed" });
		expect(await screen.findByTestId("cloud-diff")).toHaveAttribute("data-range", "3");
		await userEvent.click(screen.getByRole("tab", { name: "File" }));
		// Code added to the chat from the complete file names the commit it was read at.
		expect(screen.getByText("# Hello")).toHaveAttribute("data-commit", "abc");
		expect(screen.getByText("# Hello")).toHaveAttribute("data-range", "3");
	});

	it("never opens another branch's or a commit's file for editing, even when asked to", async () => {
		// Saving it would write that revision's content over the worktree's file.
		const updateWorkspaceReviewFile = vi.fn();
		const code = { ...detail, path: "a.ts" };
		const view = { branch: "feat/x", expectedTipSha: "a".repeat(40) };
		const source = { kind: "snapshot" as const, view: { branch: "feat/x" }, commitShas: [], label: "feat/x" };
		for (const props of [{ view, source }, { commitSha: "abc", scope: "committed" as const }]) {
			const client = { getWorkspaceReviewFile: vi.fn().mockResolvedValue(code), updateWorkspaceReviewFile } as unknown as CloudCpClient;
			const { unmount } = renderPane(client, { ...props, path: "a.ts", initialEditing: true, initialMode: "file" });
			expect(await screen.findByText("# Hello")).toBeInTheDocument();
			expect(screen.queryByRole("textbox", { name: "editor" })).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Edit file" })).toBeDisabled();
			await userEvent.keyboard("{Control>}s{/Control}");
			unmount();
		}
		expect(updateWorkspaceReviewFile).not.toHaveBeenCalled();
		// The worktree's own file still opens for editing when asked to.
		const client = { getWorkspaceReviewFile: vi.fn().mockResolvedValue(code), updateWorkspaceReviewFile } as unknown as CloudCpClient;
		renderPane(client, { path: "a.ts", initialEditing: true, initialMode: "file" });
		expect(await screen.findByRole("textbox", { name: "editor" })).toBeInTheDocument();
	});

	it("keeps a sibling repository's file out of the chat in the complete file too", async () => {
		// Its path is relative to that repository, so a chat reference would name the wrong file.
		const client = { getWorkspaceReviewFile: vi.fn().mockResolvedValue(detail) } as unknown as CloudCpClient;
		renderPane(client, { chatReferences: false });
		expect(await screen.findByTestId("cloud-diff")).toHaveAttribute("data-chat", "false");
		await userEvent.click(screen.getByRole("tab", { name: "File" }));
		expect(screen.getByText("# Hello")).toHaveAttribute("data-chat", "false");
	});
	it("explains a Cloud load failure, offers Retry, and folds the raw error away", async () => {
		const getWorkspaceReviewFile = vi.fn().mockRejectedValueOnce(new CloudCpError("workspace version moved on", { status: 409, code: "WORKSPACE_FILE_STALE", requestId: "req-9" })).mockResolvedValue(detail);
		renderPane({ getWorkspaceReviewFile } as unknown as CloudCpClient, { initialMode: "file" });
		expect(await screen.findByText("This changed in AO Cloud since you opened it. Reload it, then retry.")).toBeInTheDocument();
		expect(screen.getByText("Details")).toBeInTheDocument();
		expect(screen.getByText(/workspace version moved on/)).not.toBeVisible();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(await screen.findByText("# Hello")).toBeInTheDocument();
	});

	it.each(["WORKER_STARTING", "WORKER_UNAVAILABLE", "INTERFACE_TRANSITION_IN_PROGRESS"])("offers Retry, not Reload, for %s", async (code) => {
		const file = { ...detail, path: "a.ts" };
		const updateWorkspaceReviewFile = vi.fn().mockRejectedValue(new CloudCpError("The session is not ready yet.", { status: 409, code }));
		renderPane({ getWorkspaceReviewFile: vi.fn().mockResolvedValue(file), updateWorkspaceReviewFile } as unknown as CloudCpClient, { path: "a.ts", initialMode: "file", initialEditing: true });
		await userEvent.type(await screen.findByRole("textbox", { name: "editor" }), " changed");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("The session is not ready yet.");
		expect(within(alert).queryByRole("button", { name: "Reload" })).not.toBeInTheDocument();
		expect(within(alert).getByRole("button", { name: "Retry" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
	});

	it("retries a transient save failure directly with the same draft", async () => {
		const file = { ...detail, path: "a.ts" };
		const updateWorkspaceReviewFile = vi.fn().mockRejectedValueOnce(new CloudCpError("temporarily down", { status: 503 })).mockResolvedValue({ ...file, content: "# Hello changed" });
		const getWorkspaceReviewFile = vi.fn().mockResolvedValue(file);
		renderPane({ getWorkspaceReviewFile, updateWorkspaceReviewFile } as unknown as CloudCpClient, { path: "a.ts", initialMode: "file" });
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		await userEvent.type(screen.getByRole("textbox", { name: "editor" }), " changed");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		const alert = await screen.findByRole("alert");
		expect(within(alert).queryByRole("button", { name: "Reload" })).not.toBeInTheDocument();
		await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(updateWorkspaceReviewFile).toHaveBeenCalledTimes(2));
		expect(updateWorkspaceReviewFile).toHaveBeenLastCalledWith("org-1", "session-1", { path: "a.ts", content: "# Hello changed", expectedFileFingerprint: "fp-1" });
	});

	it.each([false, true])("saves with the draft's original fingerprint after a background refetch (initialEditing=%s)", async (initialEditing) => {
		const file = { ...detail, path: "a.ts" };
		const getWorkspaceReviewFile = vi.fn().mockResolvedValueOnce(file).mockResolvedValue({ ...file, content: "External", fileFingerprint: "fp-2" });
		const updateWorkspaceReviewFile = vi.fn().mockRejectedValue(new CloudCpError("fingerprint mismatch", { status: 409, code: "WORKSPACE_FILE_STALE" }));
		const client = { getWorkspaceReviewFile, updateWorkspaceReviewFile } as unknown as CloudCpClient;
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const onDirtyChange = vi.fn();
		renderPane(client, { path: "a.ts", initialMode: "file", initialEditing, onDirtyChange }, queryClient);
		if (!initialEditing) await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		const editor = await screen.findByRole("textbox", { name: "editor" });
		await userEvent.type(editor, " changed");
		await act(async () => { await queryClient.refetchQueries(); });
		expect(getWorkspaceReviewFile).toHaveBeenCalledTimes(2);
		expect(editor).toHaveValue("# Hello changed");
		expect(onDirtyChange).toHaveBeenLastCalledWith(true);
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await screen.findByRole("alert");
		expect(updateWorkspaceReviewFile).toHaveBeenCalledWith("org-1", "session-1", { path: "a.ts", content: "# Hello changed", expectedFileFingerprint: "fp-1" });
		expect(editor).toHaveValue("# Hello changed");
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
	});

	it("returns a reason instead of writing when the file has no save fingerprint", async () => {
		const file = { ...detail, path: "a.ts", fileFingerprint: undefined };
		const updateWorkspaceReviewFile = vi.fn();
		let save: (() => Promise<true | CloudErrorCopy>) | null = null;
		renderPane({ getWorkspaceReviewFile: vi.fn().mockResolvedValue(file), updateWorkspaceReviewFile } as unknown as CloudCpClient, { path: "a.ts", initialEditing: true, initialMode: "file", onSaveReady: (next) => { save = next; } });
		await userEvent.type(await screen.findByRole("textbox", { name: "editor" }), " changed");
		await expect(save!()).resolves.toMatchObject({ summary: "The file's editor is not ready to save. Cancel to return to the file.", retryable: false });
		expect(updateWorkspaceReviewFile).not.toHaveBeenCalled();
	});

	it.each([true, false])("answers a save requested mid-save with that save's outcome (succeeds=%s)", async (succeeds) => {
		const file = { ...detail, path: "a.ts" };
		let settle!: () => void;
		const updateWorkspaceReviewFile = vi.fn(() => new Promise((resolve, reject) => {
			settle = () => succeeds ? resolve({ ...file, content: "# Hello changed", fileFingerprint: "fp-2" }) : reject(new Error("network down"));
		}));
		const client = { getWorkspaceReviewFile: vi.fn().mockResolvedValue(file), updateWorkspaceReviewFile } as unknown as CloudCpClient;
		let save: (() => Promise<true | CloudErrorCopy>) | null = null;
		renderPane(client, { path: "a.ts", initialMode: "file", initialEditing: true, onSaveReady: (next) => { save = next; } });
		await userEvent.type(await screen.findByRole("textbox", { name: "editor" }), " changed");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(updateWorkspaceReviewFile).toHaveBeenCalledTimes(1));
		const closeSave = save!();
		await act(async () => { settle(); });
		if (succeeds) await expect(closeSave).resolves.toBe(true);
		else await expect(closeSave).resolves.toMatchObject({ summary: "network down" });
		expect(updateWorkspaceReviewFile).toHaveBeenCalledTimes(1);
	});

	it("answers a save after a successful one without writing again", async () => {
		const file = { ...detail, path: "a.ts" };
		const updateWorkspaceReviewFile = vi.fn().mockResolvedValue({ ...file, content: "# Hello changed", fileFingerprint: "fp-2" });
		const client = { getWorkspaceReviewFile: vi.fn().mockResolvedValue(file), updateWorkspaceReviewFile } as unknown as CloudCpClient;
		let save: (() => Promise<true | CloudErrorCopy>) | null = null;
		renderPane(client, { path: "a.ts", initialMode: "file", initialEditing: true, onSaveReady: (next) => { save = next; } });
		await userEvent.type(await screen.findByRole("textbox", { name: "editor" }), " changed");
		await act(async () => { await expect(save!()).resolves.toBe(true); });
		expect(updateWorkspaceReviewFile).toHaveBeenCalledTimes(1);
		// A retried "Save all" asks again: the saved file has nothing left to write,
		// and must not be written with an empty draft and its old fingerprint.
		await act(async () => { await expect(save!()).resolves.toBe(true); });
		expect(updateWorkspaceReviewFile).toHaveBeenCalledTimes(1);
	});

	it.each([false, true])("refreshes a conflict fingerprint without losing the draft (initialEditing=%s)", async (initialEditing) => {
		const updateWorkspaceReviewFile = vi.fn().mockRejectedValue(new CloudCpError("fingerprint mismatch", { status: 409, code: "WORKSPACE_FILE_STALE" }));
		const getWorkspaceReviewFile = vi.fn().mockResolvedValueOnce(detail).mockResolvedValue({ ...detail, content: "# External", fileFingerprint: "fp-2" });
		const client = { getWorkspaceReviewFile, updateWorkspaceReviewFile } as unknown as CloudCpClient;
		renderPane(client, { initialMode: "file", initialEditing });
		if (!initialEditing) await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		await screen.findByRole("textbox", { name: "Edit README.md" });
		const editor = screen.getByRole("textbox", { name: "Edit README.md" }).querySelector<HTMLElement>(".cm-content");
		await userEvent.click(editor!);
		await userEvent.keyboard("{Control>}a{/Control}# Changed");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("This changed in AO Cloud since you opened it. Reload it, then retry.");
		expect(within(alert).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
		await userEvent.click(within(alert).getByRole("button", { name: "Reload" }));
		await screen.findByText("The file changed. Saving will overwrite the newer version.");
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Allow overwrite" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
		expect(editor).toHaveTextContent("# Changed");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(updateWorkspaceReviewFile).toHaveBeenLastCalledWith("org-1", "session-1", { path: "README.md", content: "# Changed", expectedFileFingerprint: "fp-2" }));
		expect(within(alert).getByText(/fingerprint mismatch/)).not.toBeVisible();
	});

	it("drops a reloaded conflict baseline once editing is cancelled, so a later transient failure offers Retry", async () => {
		const updateWorkspaceReviewFile = vi.fn()
			.mockRejectedValueOnce(new CloudCpError("fingerprint mismatch", { status: 409, code: "WORKSPACE_FILE_STALE" }))
			.mockRejectedValue(new CloudCpError("the worker is restarting", { status: 503, code: "WORKER_UNAVAILABLE" }));
		const file = { ...detail, path: "a.ts" };
		const getWorkspaceReviewFile = vi.fn().mockResolvedValueOnce(file).mockResolvedValue({ ...file, content: "external", fileFingerprint: "fp-2" });
		const client = { getWorkspaceReviewFile, updateWorkspaceReviewFile } as unknown as CloudCpClient;
		renderPane(client, { initialMode: "file", path: "a.ts" });
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		await userEvent.type(screen.getByRole("textbox", { name: "editor" }), " changed");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		const conflict = await screen.findByRole("alert");
		await userEvent.click(within(conflict).getByRole("button", { name: "Reload" }));
		await screen.findByText("The file changed. Saving will overwrite the newer version.");

		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await userEvent.click(screen.getByRole("button", { name: "Edit file" }));
		await userEvent.type(screen.getByRole("textbox", { name: "editor" }), " again");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));

		const transient = await screen.findByRole("alert");
		expect(transient).toHaveTextContent("the worker is restarting");
		expect(screen.queryByText("The file changed. Saving will overwrite the newer version.")).not.toBeInTheDocument();
		expect(within(transient).queryByRole("button", { name: "Allow overwrite" })).not.toBeInTheDocument();
		expect(within(transient).getByRole("button", { name: "Retry" })).toBeInTheDocument();
	});
});

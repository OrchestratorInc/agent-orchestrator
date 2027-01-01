import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { CloudCpClient } from "../../lib/cloud-cp";
import { TooltipProvider } from "../ui/tooltip";
import {
	ARTIFACT_COMMENTS_CONNECT,
	ARTIFACT_COMMENTS_PROTOCOL_VERSION,
	type ArtifactCommentsSnapshot,
	type ArtifactCommentThread,
} from "../../../shared/artifact-comments";
import { ThreadView, type ArtifactThreadActions } from "./ArtifactCommentsPanel";
import { ArtifactCommentEditConflictError, useArtifactComments } from "./useArtifactComments";
import { useCommentBridge } from "./useCommentBridge";

const mocks = vi.hoisted(() => ({ client: {} as Record<string, unknown> }));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp.test", userId: "owner-1" }) }));

const newAnchor = { path: "body>main:1>p:2", tag: "p", textHash: "0123456789abcdef", excerpt: "Staging first." };

const sam = { id: "sam-1", name: "Sam" };
const aditi = { id: "owner-1", name: "Aditi" };

function thread(over: Partial<ArtifactCommentThread> = {}): ArtifactCommentThread {
	return {
		id: "t1",
		version: 3,
		status: "open",
		anchor: { path: "body>main:1>h1:1", tag: "h1", textHash: "9f2c00000000abcd", excerpt: "Cloudflare staging setup for shared video streaming" },
		createdAt: "2026-11-23T08:00:00Z",
		updatedAt: "2026-11-23T09:00:00Z",
		resolvedBy: null,
		resolvedAt: null,
		sentToAgentAt: null,
		sentToAgentCount: 0,
		comments: [
			{ id: "c1", threadId: "t1", clientId: "k1", author: sam, body: "Can we say \"staging only\" in the title? People will skim this and assume it's production.", createdAt: "2026-11-23T08:00:00Z", editedAt: null, deleted: false },
			{ id: "c2", threadId: "t1", clientId: "k2", author: aditi, body: "Yes, will add.", createdAt: "2026-11-23T09:00:00Z", editedAt: null, deleted: false },
		],
		...over,
	};
}

function snapshot(over: Partial<ArtifactCommentsSnapshot> = {}): ArtifactCommentsSnapshot {
	return { version: 3, currentVersion: 3, revision: 41, you: { userId: "owner-1", isOwner: true }, threads: [thread()], ...over };
}

type CommentMethods = Pick<CloudCpClient, "listArtifactShareComments" | "createArtifactShareThread" | "replyArtifactShareThread" | "setArtifactShareThreadStatus" | "editArtifactShareComment" | "deleteArtifactShareComment" | "markArtifactShareThreadSent">;
type FakeClient = { [K in keyof CommentMethods]: Mock<CommentMethods[K]> };

function fakeClient(snap: ArtifactCommentsSnapshot = snapshot()): FakeClient {
	const client: FakeClient = {
		listArtifactShareComments: vi.fn().mockResolvedValue({ notModified: false, snapshot: snap, etag: "\"r41-v3\"" }),
		createArtifactShareThread: vi.fn(),
		replyArtifactShareThread: vi.fn(),
		setArtifactShareThreadStatus: vi.fn(),
		editArtifactShareComment: vi.fn(),
		deleteArtifactShareComment: vi.fn(),
		markArtifactShareThreadSent: vi.fn().mockResolvedValue({ ...snap.threads[0], sentToAgentAt: "2026-11-23T10:42:00Z", sentToAgentCount: 1 }),
	};
	mocks.client = client;
	return client;
}

function wrap(_client: FakeClient) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>{children}</TooltipProvider>
		</QueryClientProvider>
	);
}

afterEach(() => vi.useRealTimers());

describe("useArtifactComments", () => {
	it("keeps the same snapshot when the control plane answers no change", async () => {
		const client = fakeClient();
		const { result } = renderHook(() => useArtifactComments("cf-staging-x7"), { wrapper: wrap(client) });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());
		const first = result.current.snapshot;
		client.listArtifactShareComments.mockResolvedValue({ notModified: true, etag: "\"r41-v3\"" });
		await act(async () => { await result.current.refetch(); });
		expect(client.listArtifactShareComments).toHaveBeenLastCalledWith("cf-staging-x7", expect.objectContaining({ etag: "\"r41-v3\"" }));
		expect(result.current.snapshot).toBe(first);
		expect(result.current.openCount).toBe(1);
	});

	it("reads once when the panel opens, then every 30 seconds only while it is open", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const client = fakeClient();
		// The header's count reads always; opening comments adds the panel's own reader.
		function Viewer({ open }: { open: boolean }) {
			useArtifactComments("cf-staging-x7");
			return open ? <Panel /> : null;
		}
		function Panel() {
			useArtifactComments("cf-staging-x7", { panelOpen: true });
			return null;
		}
		const Wrapper = wrap(client);
		const { rerender } = render(<Wrapper><Viewer open={false} /></Wrapper>);
		await waitFor(() => expect(client.listArtifactShareComments).toHaveBeenCalledTimes(1));
		await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
		expect(client.listArtifactShareComments).toHaveBeenCalledTimes(1);
		rerender(<Wrapper><Viewer open /></Wrapper>);
		await waitFor(() => expect(client.listArtifactShareComments).toHaveBeenCalledTimes(2));
		await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
		// One read for opening, not a second that cancels the first.
		expect(client.listArtifactShareComments).toHaveBeenCalledTimes(2);
		expect(client.listArtifactShareComments.mock.calls.every(([, options]) => !options?.signal?.aborted)).toBe(true);
		await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
		await waitFor(() => expect(client.listArtifactShareComments).toHaveBeenCalledTimes(3));
	});

	it("shows your new comment once when a read lands before the write's answer", async () => {
		const client = fakeClient();
		let answer: (value: ArtifactCommentThread) => void = () => undefined;
		client.createArtifactShareThread.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		const { result } = renderHook(() => useArtifactComments("cf-staging-x7"), { wrapper: wrap(client) });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());
		const copies = () => result.current.snapshot!.threads.flatMap((one) => one.comments).filter((comment) => comment.body === "Which account?").length;
		let posting: Promise<unknown> = Promise.resolve();
		act(() => { posting = result.current.createThread(newAnchor, "Which account?", "k-dup"); });
		await waitFor(() => expect(copies()).toBe(1));
		const saved = thread({ id: "t9", anchor: newAnchor, comments: [{ id: "c9", threadId: "t9", clientId: "k-dup", author: aditi, body: "Which account?", createdAt: "2026-11-23T11:00:00Z", editedAt: null, deleted: false }] });
		client.listArtifactShareComments.mockResolvedValue({ notModified: false, snapshot: snapshot({ threads: [thread(), saved] }), etag: "\"r42-v3\"" });
		await act(async () => { await result.current.refetch(); });
		expect(copies()).toBe(1);
		answer(saved);
		await act(async () => { await posting; });
		expect(copies()).toBe(1);
	});

	it("saves an edit when a fresh read confirms the original body is unchanged", async () => {
		const client = fakeClient();
		const updated = { ...thread().comments[1], body: "Updated text.", editedAt: "2026-11-23T10:00:00Z" };
		client.editArtifactShareComment.mockImplementation(async () => {
			client.listArtifactShareComments.mockResolvedValue({ notModified: false, snapshot: snapshot({ threads: [thread({ comments: [thread().comments[0], updated] })] }), etag: "\"r42-v3\"" });
			return updated;
		});
		const { result } = renderHook(() => useArtifactComments("cf-staging-x7"), { wrapper: wrap(client) });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());
		await act(async () => { await result.current.edit("c2", "Updated text.", "Yes, will add."); });
		expect(client.listArtifactShareComments).toHaveBeenCalledWith("cf-staging-x7", { allVersions: true });
		expect(client.editArtifactShareComment).toHaveBeenCalledWith("cf-staging-x7", "c2", { body: "Updated text." });
		await waitFor(() => expect(result.current.snapshot!.threads[0].comments[1].body).toBe("Updated text."));
	});

	it("rejects a stale edit without calling the edit API when the server body changed or was deleted", async () => {
		const client = fakeClient();
		const { result } = renderHook(() => useArtifactComments("cf-staging-x7"), { wrapper: wrap(client) });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());
		const changed = thread({ comments: [thread().comments[0], { ...thread().comments[1], body: "Newer from window 2." }] });
		client.listArtifactShareComments.mockResolvedValueOnce({ notModified: false, snapshot: snapshot({ threads: [changed] }), etag: "\"r42-v3\"" });
		await expect(result.current.edit("c2", "Old draft.", "Yes, will add.")).rejects.toMatchObject({ name: "ArtifactCommentEditConflictError", reason: "changed" });
		expect(client.editArtifactShareComment).not.toHaveBeenCalled();

		const deleted = thread({ comments: [thread().comments[0], { ...thread().comments[1], deleted: true }] });
		client.listArtifactShareComments.mockResolvedValueOnce({ notModified: false, snapshot: snapshot({ threads: [deleted] }), etag: "\"r43-v3\"" });
		await expect(result.current.edit("c2", "Old draft.", "Yes, will add.")).rejects.toMatchObject({ name: "ArtifactCommentEditConflictError", reason: "deleted" });
		expect(client.editArtifactShareComment).not.toHaveBeenCalled();
	});

	it("rejects an edit when the preflight read fails or returns 304 without a snapshot", async () => {
		const client = fakeClient();
		const { result } = renderHook(() => useArtifactComments("cf-staging-x7"), { wrapper: wrap(client) });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());
		client.listArtifactShareComments.mockRejectedValueOnce(new Error("offline"));
		await expect(result.current.edit("c2", "Draft.", "Yes, will add.")).rejects.toMatchObject({ name: "ArtifactCommentEditConflictError", reason: "unverified" });
		client.listArtifactShareComments.mockResolvedValueOnce({ notModified: true, etag: "\"r41-v3\"" });
		await expect(result.current.edit("c2", "Draft.", "Yes, will add.")).rejects.toMatchObject({ name: "ArtifactCommentEditConflictError", reason: "unverified" });
		expect(client.editArtifactShareComment).not.toHaveBeenCalled();
	});
});

describe("ThreadView stale-edit conflict handling", () => {
	function actions(edit: ArtifactThreadActions["edit"], drafts = new Map<string, string>(), draftOrigins = new Map<string, string>()): ArtifactThreadActions {
		return { edit, reply: vi.fn(), setStatus: vi.fn(), remove: vi.fn(), markSent: vi.fn(), drafts, draftOrigins };
	}

	it("keeps draft and original body across remounts and polls, then surfaces the conflict and saved body on Save", async () => {
		const drafts = new Map([["c2", "Window 1 draft"]]);
		const draftOrigins = new Map([["c2", "Yes, will add."]]);
		const edit = vi.fn().mockRejectedValueOnce(new ArtifactCommentEditConflictError("changed"));
		const Wrapper = wrap(fakeClient());
		const polled = thread({ comments: [thread().comments[0], { ...thread().comments[1], body: "Window 2 saved." }] });
		const { rerender } = render(<Wrapper><ThreadView comments={actions(edit, drafts, draftOrigins)} thread={polled} viewer={{ userId: "owner-1", isOwner: true }} /></Wrapper>);
		expect(screen.getByRole("textbox", { name: "Edit" })).toHaveValue("Window 1 draft");
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("This comment changed elsewhere. Your draft is kept here."));
		expect(edit).toHaveBeenCalledWith("c2", "Window 1 draft", "Yes, will add.");
		expect(screen.getByRole("textbox", { name: "Edit" })).toHaveValue("Window 1 draft");
		expect(screen.getByTestId("artifact-comment-saved-body")).toHaveTextContent("Window 2 saved.");
		expect(drafts.get("c2")).toBe("Window 1 draft");
		expect(draftOrigins.get("c2")).toBe("Yes, will add.");
		rerender(<Wrapper><ThreadView comments={actions(edit, drafts, draftOrigins)} thread={polled} viewer={{ userId: "owner-1", isOwner: true }} /></Wrapper>);
		expect(screen.getByRole("textbox", { name: "Edit" })).toHaveValue("Window 1 draft");
		fireEvent.click(screen.getByRole("button", { name: "Continue with latest" }));
		expect(drafts.get("c2")).toBe("Window 1 draft");
		expect(draftOrigins.get("c2")).toBe("Window 2 saved.");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		edit.mockResolvedValueOnce({ ...polled.comments[1], body: "Window 1 draft" });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(edit).toHaveBeenLastCalledWith("c2", "Window 1 draft", "Window 2 saved."));
	});

	it("allows retrying after an unverifiable preflight without losing the draft", async () => {
		const drafts = new Map([["c2", "Retry draft"]]);
		const draftOrigins = new Map([["c2", "Yes, will add."]]);
		const edit = vi.fn()
			.mockRejectedValueOnce(new ArtifactCommentEditConflictError("unverified"))
			.mockResolvedValueOnce({ ...thread().comments[1], body: "Retry draft" });
		const Wrapper = wrap(fakeClient());
		render(<Wrapper><ThreadView comments={actions(edit, drafts, draftOrigins)} thread={thread()} viewer={{ userId: "owner-1", isOwner: true }} /></Wrapper>);
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check for newer edits. Your draft is kept here."));
		expect(screen.getByRole("textbox", { name: "Edit" })).toHaveValue("Retry draft");
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(edit).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit" })).not.toBeInTheDocument());
		expect(drafts.has("c2")).toBe(false);
		expect(draftOrigins.has("c2")).toBe(false);
	});

	it("keeps the editor open with the draft and disables Save when the comment was deleted", async () => {
		const deletedDrafts = new Map([["c2", "Unsaved after delete"]]);
		const deletedOrigins = new Map([["c2", "Yes, will add."]]);
		const deletedEdit = vi.fn().mockRejectedValueOnce(new ArtifactCommentEditConflictError("deleted"));
		const deletedThread = thread({ comments: [thread().comments[0], { ...thread().comments[1], deleted: true }] });
		const Wrapper = wrap(fakeClient());
		const { rerender, unmount } = render(<Wrapper><ThreadView comments={actions(deletedEdit, deletedDrafts, deletedOrigins)} thread={thread()} viewer={{ userId: "owner-1", isOwner: true }} /></Wrapper>);
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("This comment was deleted elsewhere. Your draft is kept here."));
		rerender(<Wrapper><ThreadView comments={actions(deletedEdit, deletedDrafts, deletedOrigins)} thread={deletedThread} viewer={{ userId: "owner-1", isOwner: true }} /></Wrapper>);
		expect(screen.getByRole("textbox", { name: "Edit" })).toHaveValue("Unsaved after delete");
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
		unmount();
		render(<Wrapper><ThreadView comments={actions(deletedEdit, deletedDrafts, deletedOrigins)} thread={deletedThread} viewer={{ userId: "owner-1", isOwner: true }} /></Wrapper>);
		expect(screen.getByRole("textbox", { name: "Edit" })).toHaveValue("Unsaved after delete");
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
	});
});

describe("useCommentBridge", () => {
	it("hands the frame a private port on load and listens only on it", async () => {
		const frame = document.createElement("iframe");
		document.body.append(frame);
		const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
		const onPick = vi.fn();
		renderHook(() => useCommentBridge(frame, { onPick }));
		act(() => { frame.dispatchEvent(new Event("load")); });
		expect(post).toHaveBeenCalledWith({ type: ARTIFACT_COMMENTS_CONNECT, protocol: ARTIFACT_COMMENTS_PROTOCOL_VERSION }, "*", [expect.any(MessagePort)]);
		const port = (post.mock.calls[0] as unknown as [unknown, string, MessagePort[]])[2][0];
		const bridgeSide = vi.fn();
		port.onmessage = bridgeSide;
		// A window message never counts, even one shaped like the bridge's.
		act(() => { window.dispatchEvent(new MessageEvent("message", { data: { type: "pick", anchor: { path: "body>p:1", tag: "p", textHash: "0123456789abcdef", excerpt: "Intro" } } })); });
		expect(onPick).not.toHaveBeenCalled();
		port.postMessage({ type: "ready", protocol: ARTIFACT_COMMENTS_PROTOCOL_VERSION });
		port.postMessage({ type: "pick", anchor: { path: "body>p:1", tag: "p", textHash: "0123456789abcdef", excerpt: "Intro" } });
		await waitFor(() => expect(onPick).toHaveBeenCalledWith({ path: "body>p:1", tag: "p", textHash: "0123456789abcdef", excerpt: "Intro" }));
		// Theme goes over right after ready.
		await waitFor(() => expect(bridgeSide.mock.calls.some(([event]) => (event as MessageEvent).data.type === "theme")).toBe(true));
		port.close();
		frame.remove();
	});

	it("says the page is unsupported when no ready comes within 3 seconds of a load, and not once one does", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const frame = document.createElement("iframe");
		document.body.append(frame);
		const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
		const { result } = renderHook(() => useCommentBridge(frame, {}));
		act(() => { frame.dispatchEvent(new Event("load")); });
		await act(async () => { await vi.advanceTimersByTimeAsync(2_900); });
		expect(result.current.unsupported).toBe(false);
		await act(async () => { await vi.advanceTimersByTimeAsync(200); });
		expect(result.current.unsupported).toBe(true);
		// A reload whose bridge answers clears it.
		act(() => { frame.dispatchEvent(new Event("load")); });
		expect(result.current.unsupported).toBe(false);
		const port = (post.mock.calls[1] as unknown as [unknown, string, MessagePort[]])[2][0];
		port.postMessage({ type: "ready", protocol: ARTIFACT_COMMENTS_PROTOCOL_VERSION });
		await act(async () => { await vi.advanceTimersByTimeAsync(3_500); });
		expect(result.current.unsupported).toBe(false);
		port.close();
		frame.remove();
	});

	it("ignores a ready for another protocol version: nothing from the page counts", async () => {
		const frame = document.createElement("iframe");
		document.body.append(frame);
		const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
		const onPick = vi.fn();
		renderHook(() => useCommentBridge(frame, { onPick }));
		act(() => { frame.dispatchEvent(new Event("load")); });
		const port = (post.mock.calls[0] as unknown as [unknown, string, MessagePort[]])[2][0];
		port.postMessage({ type: "ready", protocol: ARTIFACT_COMMENTS_PROTOCOL_VERSION + 1 });
		port.postMessage({ type: "pick", anchor: { path: "body>p:1", tag: "p", textHash: "0123456789abcdef", excerpt: "Intro" } });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(onPick).not.toHaveBeenCalled();
		port.close();
		frame.remove();
	});
});

describe("ThreadView reply keyboard handling", () => {
	it("ignores Alt+Enter, Cmd/Ctrl+Alt+Enter, Shift+Enter, and IME Enter, and posts on plain Enter", async () => {
		const reply = vi.fn().mockResolvedValue(undefined);
		const actions: ArtifactThreadActions = {
			reply,
			setStatus: vi.fn().mockResolvedValue(undefined),
			edit: vi.fn().mockResolvedValue(undefined),
			remove: vi.fn().mockResolvedValue(undefined),
			markSent: vi.fn().mockResolvedValue(undefined),
		};
		const Wrapper = wrap(fakeClient());
		render(
			<Wrapper>
				<ThreadView comments={actions} thread={thread()} viewer={{ userId: "owner-1", isOwner: true }} />
			</Wrapper>,
		);

		const textarea = screen.getByRole("textbox");
		fireEvent.change(textarea, { target: { value: "Draft reply" } });

		fireEvent.keyDown(textarea, { key: "Enter", altKey: true });
		fireEvent.keyDown(textarea, { key: "Enter", altKey: true, metaKey: true });
		fireEvent.keyDown(textarea, { key: "Enter", altKey: true, ctrlKey: true });
		fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
		fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });

		expect(reply).not.toHaveBeenCalled();
		expect(textarea).toHaveValue("Draft reply");

		fireEvent.keyDown(textarea, { key: "Enter" });
		await waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
		expect(reply).toHaveBeenCalledWith("t1", "Draft reply", expect.any(String));
		await waitFor(() => expect(textarea).toHaveValue(""));
	});
});

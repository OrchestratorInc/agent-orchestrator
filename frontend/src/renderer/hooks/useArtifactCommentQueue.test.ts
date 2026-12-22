import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { artifactCommentsKey, queuedCommentIds, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { useUiStore } from "../stores/ui-store";
import { useArtifactCommentQueue } from "./useArtifactCommentQueue";

const key = artifactCommentsKey("sess-q", "plan.md");
const artifact = () => useArtifactCommentsStore.getState().pending[key];

describe("useArtifactCommentQueue", () => {
	afterEach(() => {
		useArtifactCommentsStore.setState({ pending: {}, sending: [] });
		window.localStorage.removeItem("ao.artifactComments.carried");
	});

	it("leaves a note on the file as a thread, and puts nothing in the chat box", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "selection", quote: "Ship on Friday." }, "  Say which Friday "));
		expect(result.current.comments.map((pin) => [pin.place, pin.feedback])).toEqual([[{ kind: "selection", quote: "Ship on Friday." }, "Say which Friday"]]);
		expect(artifact()?.threads?.[0]?.comments.map((comment) => comment.body)).toEqual(["Say which Friday"]);
		expect(artifact()?.comments).toEqual([]);
	});

	it("keeps where a picked element with no text is, when the page told", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ path: "page.html", name: "page.html", sessionId: "s1" }));
		act(() => {
			result.current.add({ path: "page.html", side: "file", element: "the picked canvas", elementPath: "body>canvas:1", elementSignature: "canvas#orders" }, "Label the axis.");
			result.current.add({ path: "page.html", side: "file", element: "the picked image" }, "Crop it.");
		});
		const saved = result.current.threads.map((thread) => thread.place);
		expect(saved).toEqual([{ kind: "described", where: "the picked canvas", path: "body>canvas:1", signature: "canvas#orders" }, { kind: "described", where: "the picked image" }]);
	});

	it("sends a comment in chat at once, alone, and keeps its thread on the file", async () => {
		const sendMessage = vi.fn().mockResolvedValue(undefined);
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sendMessage, sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "selection", quote: "Intro" }, "Waiting"));
		act(() => useArtifactCommentsStore.getState().addThreadToChat(key, artifact()!.threads![0]!.id));
		act(() => result.current.addAt({ kind: "file" }, "Shorter", "send"));

		await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
		expect(sendMessage.mock.calls[0]![0]).toContain("Shorter");
		expect(sendMessage.mock.calls[0]![0]).not.toContain("Waiting");
		await waitFor(() => expect(artifact()!.comments.map((note) => note.feedback)).toEqual(["Waiting"]));
		expect(result.current.comments).toHaveLength(2);
		expect(useUiStore.getState().globalToast?.title).toBe("Sent");
	});

	it("leaves a comment that failed to send in the chat box, and says so", async () => {
		const sendMessage = vi.fn().mockRejectedValue(new Error("offline"));
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sendMessage, sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "file" }, "Shorter", "send"));

		await waitFor(() => expect(useUiStore.getState().globalToast?.tone).toBe("error"));
		expect(artifact()!.comments.map((note) => note.feedback)).toEqual(["Shorter"]);
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
	});

	it("sends only the open threads with Send N in chat, leaving a resolved one's note in the chat box", async () => {
		const sendMessage = vi.fn().mockResolvedValue(undefined);
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sendMessage, sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "selection", quote: "Intro" }, "Open one"));
		act(() => result.current.addAt({ kind: "selection", quote: "Outro" }, "Resolved one", "chat"));
		const resolved = artifact()!.threads![1]!.id;
		act(() => useArtifactCommentsStore.getState().setThreadResolved(key, resolved, true));

		let outcome = "";
		await act(async () => { outcome = await result.current.send(); });
		expect(outcome).toBe("sent");
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(sendMessage.mock.calls[0]![0]).toContain("Open one");
		expect(sendMessage.mock.calls[0]![0]).not.toContain("Resolved one");
		expect(artifact()!.comments.map((note) => note.feedback)).toEqual(["Resolved one"]);
	});

	it("sends only what the agent lacks after a Send N that failed part way, then everything again", async () => {
		const sendMessage = vi.fn<(message: string) => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
		const onSent = vi.fn();
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", onSent, path: "plan.md", sendMessage, sessionId: "sess-q" }));
		// Together past a cloud message's 64 KB.
		const bodies = ["a", "b", "c"].map((letter) => letter.repeat(30_000));
		for (const body of bodies) act(() => result.current.addAt({ kind: "file" }, body));
		await act(async () => { await expect(result.current.send()).rejects.toThrow("offline"); });
		expect(onSent).not.toHaveBeenCalled();
		expect(sendMessage.mock.calls[0]![0]).toContain("aaa");

		await act(async () => { expect(await result.current.send()).toBe("sent"); });
		const retried = sendMessage.mock.calls.slice(2).map(([text]) => text).join();
		expect(retried).not.toContain("aaa");
		expect(retried).toContain("ccc");
		expect(onSent).toHaveBeenCalledOnce();

		const before = sendMessage.mock.calls.length;
		await act(async () => { expect(await result.current.send()).toBe("sent"); });
		expect(sendMessage.mock.calls.slice(before).map(([text]) => text).join()).toContain("aaa");
	});

	it("sends every thread again once the rest of a failed Send N went from the chat box, but not once they were only taken out of it", async () => {
		const sendMessage = vi.fn<(message: string) => Promise<void>>().mockResolvedValue(undefined);
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sendMessage, sessionId: "sess-q" }));
		for (const letter of ["a", "b", "c"]) act(() => result.current.addAt({ kind: "file" }, letter.repeat(30_000)));
		const failPartWay = async () => {
			sendMessage.mockClear();
			sendMessage.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
			await act(async () => { await expect(result.current.send()).rejects.toThrow("offline"); });
			sendMessage.mockClear();
			return artifact()!.comments.map((note) => note.id);
		};
		const sentNext = async () => {
			await act(async () => { expect(await result.current.send()).toBe("sent"); });
			return sendMessage.mock.calls.map(([text]) => text).join();
		};

		const removed = await failPartWay();
		act(() => { for (const id of removed) useArtifactCommentsStore.getState().remove(key, id); });
		expect(await sentNext()).not.toContain("aaa");

		const settled = await failPartWay();
		act(() => useArtifactCommentsStore.getState().settle(settled));
		const all = await sentNext();
		expect(all).toContain("aaa");
		expect(all).toContain("ccc");
	});

	it("sends a delivered thread again once it has changed", async () => {
		const sendMessage = vi.fn<(message: string) => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sendMessage, sessionId: "sess-q" }));
		for (const letter of ["a", "b", "c"]) act(() => result.current.addAt({ kind: "file" }, letter.repeat(30_000)));
		await act(async () => { await expect(result.current.send()).rejects.toThrow("offline"); });
		act(() => useArtifactCommentsStore.getState().replyThread(key, artifact()!.threads![0]!.id, "One more thing"));
		await act(async () => { await result.current.send(); });
		expect(sendMessage.mock.calls.slice(2).map(([text]) => text).join()).toContain("One more thing");
	});

	it("does not say it sent everything while a thread waits for an earlier message", async () => {
		const sendMessage = vi.fn().mockResolvedValue(undefined);
		const onSent = vi.fn();
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", onSent, path: "plan.md", sendMessage, sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "file" }, "Carried", "chat"));
		act(() => result.current.addAt({ kind: "file" }, "Free"));
		act(() => useArtifactCommentsStore.getState().markSending([artifact()!.comments[0]!.id]));
		await act(async () => { expect(await result.current.send()).toBe("waiting"); });
		expect(sendMessage).toHaveBeenCalledOnce();
		expect(onSent).not.toHaveBeenCalled();
	});

	it("puts a comment in the chat box with Add to chat, sending nothing", () => {
		const sendMessage = vi.fn();
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sendMessage, sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "file" }, "Shorter", "chat"));
		expect(artifact()!.comments.map((note) => note.feedback)).toEqual(["Shorter"]);
		expect(result.current.comments).toHaveLength(1);
		expect(sendMessage).not.toHaveBeenCalled();
	});

	it("only adds a comment for a session that takes no messages", () => {
		const sendMessage = vi.fn();
		const { result } = renderHook(() => useArtifactCommentQueue({ canSend: false, name: "plan.md", path: "plan.md", sendMessage, sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "file" }, "Shorter", "send"));
		act(() => result.current.addAt({ kind: "file" }, "Clearer", "chat"));
		expect(result.current.comments).toHaveLength(2);
		expect(artifact()!.comments).toEqual([]);
		expect(sendMessage).not.toHaveBeenCalled();
	});

	it("keeps a thread's note in the chat box in step with the thread", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "selection", quote: "Intro" }, "Shorter"));
		const threadId = artifact()!.threads![0]!.id;
		const first = artifact()!.threads![0]!.comments[0]!.id;
		const store = useArtifactCommentsStore.getState();
		act(() => store.addThreadToChat(key, threadId));
		act(() => store.replyThread(key, threadId, "And friendlier"));
		expect(artifact()!.comments[0]!.feedback).toBe("Shorter\n\nAnd friendlier");
		act(() => store.editThreadComment(key, threadId, first, "Much shorter"));
		expect(artifact()!.comments[0]!.feedback).toBe("Much shorter\n\nAnd friendlier");
		// Removing the note from the chat box leaves the thread, no longer in chat.
		act(() => store.remove(key, artifact()!.comments[0]!.id));
		expect(queuedCommentIds(artifact()).size).toBe(0);
		expect(result.current.comments).toHaveLength(1);
		// Deleting the thread takes its note in the chat box with it.
		act(() => store.addThreadToChat(key, threadId, first));
		expect(artifact()!.comments.map((note) => note.feedback)).toEqual(["Much shorter"]);
		act(() => store.deleteThreadComment(key, threadId, first));
		expect(artifact()).toBeUndefined();
	});

	it("takes a resolved thread's pin off the file, and puts it back when reopened", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "file" }, "Rename"));
		const threadId = artifact()!.threads![0]!.id;
		act(() => useArtifactCommentsStore.getState().setThreadResolved(key, threadId, true));
		expect(result.current.comments).toEqual([]);
		expect(result.current.threads).toHaveLength(1);
		act(() => useArtifactCommentsStore.getState().setThreadResolved(key, threadId, false));
		expect(result.current.comments).toHaveLength(1);
	});
});

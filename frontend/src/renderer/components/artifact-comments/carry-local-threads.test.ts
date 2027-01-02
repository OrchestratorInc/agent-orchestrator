import { afterEach, describe, expect, it, vi } from "vitest";
import { imageCommentAnchor, isArtifactCommentAnchor, videoCommentAnchor, type ArtifactCommentAnchor } from "../../../shared/artifact-comments";
import type { CloudCpClient } from "../../lib/cloud-cp";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { carryLocalThreads, finishMoves, publishedThreadStart, versionClientId } from "./carry-local-threads";

const key = artifactCommentsKey("sess-1", "plan.md");
const owner = { sessionId: "sess-1", path: "plan.md", name: "plan.md" };
const EMPTY = "(comment on this point)";

const ME = { id: "u-1", name: "Me" };

function fakeClient(failOn?: string, version = 4, threads: unknown[] = []) {
	let made = 0;
	const createArtifactShareThread = vi.fn(async (_link: string, body: { body: string; version: number }) => {
		if (failOn && body.body.includes(failOn)) throw new Error("refused");
		made += 1;
		return { id: `t${made}`, version: body.version, comments: [{ id: `c${made}`, body: body.body, author: ME }] };
	});
	const replyArtifactShareThread = vi.fn(async (_link: string, _thread: string, body: { body: string; clientId: string }) => ({ id: "r", body: body.body, author: ME }));
	const deleteArtifactShareComment = vi.fn(async (_link: string, _id: string) => {});
	const editArtifactShareComment = vi.fn(async (_link: string, id: string, body: { body: string }) => ({ id, body: body.body }));
	const client = {
		listArtifactShareComments: vi.fn(async () => ({ notModified: false, etag: null, snapshot: { version, threads } })),
		createArtifactShareThread,
		replyArtifactShareThread,
		editArtifactShareComment,
		deleteArtifactShareComment,
	} as unknown as CloudCpClient;
	return { client, createArtifactShareThread, deleteArtifactShareComment, editArtifactShareComment, replyArtifactShareThread };
}

describe("carryLocalThreads", () => {
	afterEach(() => useArtifactCommentsStore.setState({ pending: {}, sending: [] }));

	it("keeps an image box's place, and puts the text a comment is on in its anchor and its body", async () => {
		const anchor = imageCommentAnchor({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 });
		const media = { id: "a", createdAt: "", place: { kind: "media" as const, anchor }, comments: [{ id: "c", body: "Crop", createdAt: "" }] };
		expect(await publishedThreadStart(media, EMPTY, "plan.md")).toEqual({ anchor, body: "Crop" });
		// A pin with no comment, only replies, still makes a thread on the link.
		expect(await publishedThreadStart({ ...media, comments: [{ id: "c", body: " ", createdAt: "" }] }, EMPTY, "plan.md")).toEqual({ anchor, body: EMPTY });
		const text = { id: "b", createdAt: "", place: { kind: "selection" as const, quote: "Ship on Friday." }, comments: [{ id: "c", body: "Which Friday?", createdAt: "" }] };
		const start = await publishedThreadStart(text, EMPTY, "plan.md");
		expect(start).toEqual({
			anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "Ship on Friday.", quote: "Ship on Friday." },
			body: "> Ship on Friday.\n\nWhich Friday?",
		});
		expect(isArtifactCommentAnchor(start.anchor)).toBe(true);
	});

	it.each([
		["shot.png", imageCommentAnchor({ x: 0, y: 0, w: 1, h: 1 })],
		["chart.svg", imageCommentAnchor({ x: 0, y: 0, w: 1, h: 1 })],
		["demo.mp4", videoCommentAnchor(0)],
	])("puts a comment on the whole of %s where its published page shows it", async (path, anchor) => {
		const mediaKey = artifactCommentsKey("sess-1", path);
		const store = useArtifactCommentsStore.getState();
		store.addThread(mediaKey, { sessionId: "sess-1", path, name: path }, { place: { kind: "file" }, body: "Too dark" });
		store.addThread(mediaKey, { sessionId: "sess-1", path, name: path }, { place: { kind: "line", line: 2, code: "<rect/>" }, body: "Wider" });
		const { client, createArtifactShareThread } = fakeClient();
		expect(await carryLocalThreads(client, "link-1", mediaKey, EMPTY)).toEqual({ carried: 2, failed: 0, partial: 0 });
		const sent = createArtifactShareThread.mock.calls.map(([, body]) => body as unknown as { anchor: ArtifactCommentAnchor; body: string });
		expect(sent.map((item) => item.anchor)).toEqual([anchor, anchor]);
		expect(sent.every((item) => isArtifactCommentAnchor(item.anchor))).toBe(true);
		expect(sent.map((item) => item.body)).toEqual(["Too dark", "> <rect/>\n\nWider"]);
	});

	it("puts each open thread and its replies on the link's version, and takes them off this computer", async () => {
		const store = useArtifactCommentsStore.getState();
		const first = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, first, "And the intro");
		const resolved = store.addThread(key, owner, { place: { kind: "file" }, body: "Done already" });
		store.setThreadResolved(key, resolved, true);
		const { client, createArtifactShareThread, replyArtifactShareThread } = fakeClient();

		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 1, failed: 0, partial: 0 });
		expect(createArtifactShareThread).toHaveBeenCalledExactlyOnceWith("link-1", expect.objectContaining({ version: 4, body: "Tighten it", clientId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/) }));
		expect(replyArtifactShareThread).toHaveBeenCalledExactlyOnceWith("link-1", "t1", expect.objectContaining({ body: "And the intro" }));
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.map((thread) => thread.id)).toEqual([resolved]);
	});

	it("moves only the threads picked, and leaves the rest open on this computer", async () => {
		const store = useArtifactCommentsStore.getState();
		const goes = store.addThread(key, owner, { place: { kind: "file" }, body: "On this version", stamp: "v2" });
		const stays = store.addThread(key, owner, { place: { kind: "file" }, body: "On the one before", stamp: "v1" });
		const { client, createArtifactShareThread } = fakeClient();
		expect(await carryLocalThreads(client, "link-1", key, EMPTY, (thread) => thread.id === goes)).toEqual({ carried: 1, failed: 0, partial: 0 });
		expect(createArtifactShareThread).toHaveBeenCalledExactlyOnceWith("link-1", expect.objectContaining({ body: "On this version" }));
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.map((thread) => thread.id)).toEqual([stays]);
	});

	it("puts a comment on an element at its place only on the version it was written on", async () => {
		const store = useArtifactCommentsStore.getState();
		const place = { kind: "described" as const, where: "the picked canvas", path: "body>canvas:1", signature: "canvas#orders" };
		const pageKey = artifactCommentsKey("sess-1", "page.html");
		for (const stamp of ["v2", "v1"]) store.addThread(pageKey, { ...owner, path: "page.html" }, { place, body: stamp, stamp });
		const { client, createArtifactShareThread } = fakeClient();
		await carryLocalThreads(client, "link-1", pageKey, EMPTY, undefined, async () => (thread) => thread.stamp === "v2");
		expect(createArtifactShareThread.mock.calls.map(([, body]) => (body as unknown as { anchor: ArtifactCommentAnchor }).anchor.path)).toEqual(["body>canvas:1", "body"]);
	});

	it("puts a comment on an element on the whole page when the link was republished while its version was compared", async () => {
		const place = { kind: "described" as const, where: "the picked canvas", path: "body>canvas:1", signature: "canvas#orders" };
		const pageKey = artifactCommentsKey("sess-1", "page.html");
		useArtifactCommentsStore.getState().addThread(pageKey, { ...owner, path: "page.html" }, { place, body: "Label it", stamp: "v2" });
		const { client, createArtifactShareThread } = fakeClient();
		let version = 1;
		vi.mocked(client.listArtifactShareComments).mockImplementation(async () => ({ notModified: false, etag: null, snapshot: { version, threads: [] } }) as never);
		await carryLocalThreads(client, "link-1", pageKey, EMPTY, undefined, async () => {
			version = 2;
			return () => true;
		});
		expect(createArtifactShareThread.mock.calls.map(([, body]) => body)).toMatchObject([{ version: 2, anchor: { path: "body" } }]);
	});

	it("keeps a publish's threads on this computer when the link was republished before their version was read", async () => {
		const store = useArtifactCommentsStore.getState();
		store.addThread(key, owner, { place: { kind: "selection", quote: "Ship on Friday." }, body: "Which Friday?" });
		const { client, createArtifactShareThread } = fakeClient();
		const servesIt = vi.fn(async () => false);
		expect(await carryLocalThreads(client, "link-1", key, EMPTY, () => true, undefined, servesIt)).toEqual({ carried: 0, failed: 1, partial: 0 });
		expect(createArtifactShareThread).not.toHaveBeenCalled();
		expect(useArtifactCommentsStore.getState().pending[key]?.threads).toHaveLength(1);
		// Asked once the version is read: the thread goes on that one, whatever is published after.
		servesIt.mockImplementation(async () => {
			expect(client.listArtifactShareComments).toHaveBeenCalledTimes(2);
			return true;
		});
		expect(await carryLocalThreads(client, "link-1", key, EMPTY, () => true, undefined, servesIt)).toEqual({ carried: 1, failed: 0, partial: 0 });
	});

	it("makes a thread on each new version afresh, the same one on retries to that version", async () => {
		const id = useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		const thread = useArtifactCommentsStore.getState().pending[key]!.threads![0]!;
		const clientIdFor = async (version: number) => {
			const { client, createArtifactShareThread } = fakeClient("Tighten", version);
			await carryLocalThreads(client, "link-1", key, EMPTY);
			return (createArtifactShareThread.mock.calls[0]![1] as unknown as { clientId: string }).clientId;
		};
		const first = await clientIdFor(1);
		expect(await clientIdFor(1)).toBe(first);
		expect(await clientIdFor(2)).not.toBe(first);
		expect(first).not.toBe(id);
		expect(useArtifactCommentsStore.getState().pending[key]?.threads).toEqual([{ ...thread, movingTo: "link-1" }]);
	});

	it("keeps a thread here when the server hands back one on another version", async () => {
		const id = useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		const { client, createArtifactShareThread } = fakeClient(undefined, 2);
		createArtifactShareThread.mockResolvedValueOnce({ id: "old", version: 1, comments: [{ id: "c", body: "Tighten it", author: ME }] } as never);
		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 0, failed: 1, partial: 0 });
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.map((thread) => thread.id)).toEqual([id]);
	});

	it("keeps a moved thread's note in the chat box, to go to the agent still", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.addThreadToChat(key, id);
		expect(await carryLocalThreads(fakeClient().client, "link-1", key, EMPTY)).toEqual({ carried: 1, failed: 0, partial: 0 });
		const left = useArtifactCommentsStore.getState().pending[key];
		expect(left?.threads ?? []).toEqual([]);
		// Of the moved thread now: adding that to chat finds it there.
		expect(left?.comments).toMatchObject([{ feedback: "Me: Tighten it", threadId: "t1", shared: true }]);
	});

	it("keeps a chat note of one comment on that comment, and leaves one an earlier message holds as it is", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, id, "And the intro");
		const [first, reply] = useArtifactCommentsStore.getState().pending[key]!.threads![0]!.comments;
		store.addThreadToChat(key, id, first!.id);
		store.addThreadToChat(key, id, reply!.id);
		const held = useArtifactCommentsStore.getState().pending[key]!.comments[0]!.id;
		window.localStorage.setItem("ao.artifactComments.carried", JSON.stringify({ "msg-1": { carried: { ids: [held], text: "Earlier" }, typed: "", sessionId: "sess-1" } }));
		await carryLocalThreads(fakeClient().client, "link-1", key, EMPTY);
		window.localStorage.removeItem("ao.artifactComments.carried");
		const [kept, moved] = useArtifactCommentsStore.getState().pending[key]!.comments;
		expect([kept!.feedback, kept!.threadId, kept!.shared, kept!.movedTo]).toEqual(["Tighten it", undefined, undefined, "t1"]);
		expect(moved).toMatchObject({ feedback: "Me: And the intro", threadId: "t1", commentId: "r", shared: true });
	});

	it("takes the thread an earlier try left on an older version, its answer lost, instead of making a second", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, id, "And the intro");
		const made = { id: "old", version: 1, comments: [{ id: "c-old", body: "Tighten it", author: ME, clientId: await versionClientId(id, 1), deleted: false }] };
		const { client, createArtifactShareThread, replyArtifactShareThread } = fakeClient(undefined, 2, [made]);
		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 1, failed: 0, partial: 0 });
		expect(createArtifactShareThread).not.toHaveBeenCalled();
		expect(replyArtifactShareThread).toHaveBeenCalledExactlyOnceWith("link-1", "old", expect.objectContaining({ body: "And the intro" }));
		expect(useArtifactCommentsStore.getState().pending[key]?.threads ?? []).toEqual([]);
	});

	it("leaves a thread the server refuses on this computer", async () => {
		const store = useArtifactCommentsStore.getState();
		store.addThread(key, owner, { place: { kind: "file" }, body: "Keeps" });
		const kept = store.addThread(key, owner, { place: { kind: "file" }, body: "Refused" });
		expect(await carryLocalThreads(fakeClient("Refused").client, "link-1", key, EMPTY)).toEqual({ carried: 1, failed: 1, partial: 0 });
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.map((thread) => thread.id)).toEqual([kept]);
	});

	it("tells a thread left partly on the page from one not there at all", async () => {
		const store = useArtifactCommentsStore.getState();
		const partly = store.addThread(key, owner, { place: { kind: "file" }, body: "Partly" });
		store.replyThread(key, partly, "And the intro");
		store.addThread(key, owner, { place: { kind: "file" }, body: "Refused" });
		const { client, replyArtifactShareThread } = fakeClient("Refused");
		replyArtifactShareThread.mockRejectedValueOnce(new Error("offline"));
		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 0, failed: 2, partial: 1 });
		expect(useArtifactCommentsStore.getState().pending[key]?.threads).toHaveLength(2);
	});

	it("shortens a long quote to what an anchor holds, never the comment", async () => {
		const comment = "x".repeat(5000);
		const thread = { id: "b", createdAt: "", place: { kind: "selection" as const, quote: "q".repeat(1500) }, comments: [{ id: "c", body: comment, createdAt: "" }] };
		const { anchor, body } = await publishedThreadStart(thread, EMPTY, "plan.md");
		expect(body).toBe(comment);
		expect(anchor.quote).toBe("q".repeat(1200));
		expect(anchor.excerpt.length).toBeLessThanOrEqual(120);
		expect(isArtifactCommentAnchor(anchor)).toBe(true);
	});

	it("shortens the quote of a picture's source, never the comment, to fit the body limit", async () => {
		const comment = "x".repeat(4990);
		const thread = { id: "b", createdAt: "", place: { kind: "line" as const, line: 2, code: "<rect width=\"10\"/>" }, comments: [{ id: "c", body: comment, createdAt: "" }] };
		const { body } = await publishedThreadStart(thread, EMPTY, "chart.svg");
		expect(body.endsWith(comment)).toBe(true);
		expect(body.length).toBeLessThanOrEqual(5000);
		expect(body.startsWith("> <rect…\n\n")).toBe(true);
		const full = { ...thread, comments: [{ id: "c", body: "y".repeat(5000), createdAt: "" }] };
		expect((await publishedThreadStart(full, EMPTY, "chart.svg")).body).toBe("y".repeat(5000));
	});

	it("keeps a thread replied to while it was being carried, so the reply is not lost", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		const { client, createArtifactShareThread } = fakeClient();
		createArtifactShareThread.mockImplementationOnce(async () => {
			useArtifactCommentsStore.getState().replyThread(key, id, "Late reply");
			return { id: "t1", version: 4, comments: [{ id: "c1", body: "Tighten it", author: ME }] };
		});
		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 0, failed: 1, partial: 1 });
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.[0]?.comments.map((comment) => comment.body)).toEqual(["Tighten it", "Late reply"]);
	});

	it("brings text edited since an earlier try over to what that try left, then takes the thread off this computer", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, id, "Shorter intro");
		const { client, createArtifactShareThread, editArtifactShareComment, replyArtifactShareThread } = fakeClient();
		createArtifactShareThread.mockResolvedValueOnce({ id: "t1", version: 4, comments: [{ id: "c1", body: "Tighten", author: ME }] } as never);
		replyArtifactShareThread.mockResolvedValueOnce({ id: "r1", body: "Short intro", author: ME } as never);

		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 1, failed: 0, partial: 0 });
		expect(editArtifactShareComment).toHaveBeenCalledWith("link-1", "c1", { body: "Tighten it" });
		expect(editArtifactShareComment).toHaveBeenCalledWith("link-1", "r1", { body: "Shorter intro" });
		expect(useArtifactCommentsStore.getState().pending[key]?.threads ?? []).toEqual([]);
	});

	it("does not publish a thread deleted or resolved before its turn", async () => {
		const store = useArtifactCommentsStore.getState();
		store.addThread(key, owner, { place: { kind: "file" }, body: "First" });
		const deleted = store.addThread(key, owner, { place: { kind: "file" }, body: "Deleted" });
		const resolved = store.addThread(key, owner, { place: { kind: "file" }, body: "Resolved" });
		const { client, createArtifactShareThread } = fakeClient();
		createArtifactShareThread.mockImplementationOnce(async () => {
			useArtifactCommentsStore.getState().deleteThread(key, deleted);
			useArtifactCommentsStore.getState().setThreadResolved(key, resolved, true);
			return { id: "t1", version: 4, comments: [{ id: "c1", body: "First", author: ME }] };
		});
		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 1, failed: 0, partial: 0 });
		expect(createArtifactShareThread).toHaveBeenCalledOnce();
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.map((thread) => thread.id)).toEqual([resolved]);
	});

	it("takes a thread's published copy off the link when it is deleted here while it is posted", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, id, "And the intro");
		const { client, deleteArtifactShareComment, replyArtifactShareThread } = fakeClient();
		replyArtifactShareThread.mockImplementationOnce(async () => {
			useArtifactCommentsStore.getState().deleteThread(key, id);
			return { id: "r1", body: "And the intro", author: ME };
		});
		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 0, failed: 0, partial: 0 });
		expect(deleteArtifactShareComment.mock.calls.map(([, comment]) => comment)).toEqual(["r1", "c1"]);
	});

	it("moves a file's threads once when asked again while they are moving, leaving their published copies", async () => {
		const store = useArtifactCommentsStore.getState();
		store.addThread(key, owner, { place: { kind: "file" }, body: "First" });
		store.addThread(key, owner, { place: { kind: "file" }, body: "Second" });
		const { client, createArtifactShareThread, deleteArtifactShareComment } = fakeClient();
		let post!: () => void;
		createArtifactShareThread.mockImplementationOnce(async () => {
			await new Promise<void>((resolve) => { post = resolve; });
			return { id: "t0", version: 4, comments: [{ id: "c0", body: "First", author: ME }] };
		});
		const first = carryLocalThreads(client, "link-1", key, EMPTY);
		await vi.waitFor(() => expect(createArtifactShareThread).toHaveBeenCalledOnce());
		const second = carryLocalThreads(client, "link-1", key, EMPTY);
		post();
		expect(await Promise.all([first, second])).toEqual([{ carried: 2, failed: 0, partial: 0 }, { carried: 2, failed: 0, partial: 0 }]);
		expect(createArtifactShareThread).toHaveBeenCalledTimes(2);
		expect(deleteArtifactShareComment).not.toHaveBeenCalled();
		expect(useArtifactCommentsStore.getState().pending[key]?.threads ?? []).toEqual([]);
		// A later move runs afresh.
		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 0, failed: 0, partial: 0 });
	});

	it("gives each move of other threads its own result, one after the other", async () => {
		const store = useArtifactCommentsStore.getState();
		const first = store.addThread(key, owner, { place: { kind: "file" }, body: "First" });
		store.addThread(key, owner, { place: { kind: "file" }, body: "Refused" });
		const { client } = fakeClient("Refused");
		const finish = carryLocalThreads(client, "link-1", key, EMPTY, (thread) => thread.id === first);
		const publish = carryLocalThreads(client, "link-1", key, EMPTY, (thread) => thread.id !== first);
		expect(await Promise.all([finish, publish])).toEqual([{ carried: 1, failed: 0, partial: 0 }, { carried: 0, failed: 1, partial: 0 }]);
	});

	it("still takes a thread for the published one after the user's own move of it failed while it was to be finished", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, id, "And the intro");
		store.setMovingTo(key, id, "link-1");
		const made = { id: "t1", version: 4, status: "open", anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "" }, comments: [{ id: "c1", body: "Tighten it", author: ME, clientId: await versionClientId(id, 4), deleted: false }] };
		const { client, replyArtifactShareThread } = fakeClient(undefined, 4, [made]);
		replyArtifactShareThread.mockRejectedValue(new Error("offline"));
		const finish = finishMoves(client, "link-1", key, [made] as never, undefined, EMPTY);
		await Promise.all([finish, carryLocalThreads(client, "link-1", key, EMPTY)]);
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.[0]?.movingTo).toBe("link-1");
	});

	it("does not put a thread back whose copy was deleted on the link before its move was finished, on a version published since", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, id, "And the intro");
		store.setMovingTo(key, id, "link-1");
		const made = { id: "t1", version: 4, status: "open", anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "" }, comments: [{ id: "c1", body: "Tighten it", author: ME, clientId: await versionClientId(id, 4), deleted: false }] };
		const { client, createArtifactShareThread, replyArtifactShareThread } = fakeClient(undefined, 5);
		await finishMoves(client, "link-1", key, [made] as never, undefined, EMPTY);
		expect(createArtifactShareThread).not.toHaveBeenCalled();
		expect(replyArtifactShareThread).not.toHaveBeenCalled();
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.map((thread) => thread.id)).toEqual([id]);
	});

	it("keeps a reply someone left on the link in the chat note of a thread whose move is tried again", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, id, "And the intro");
		store.addThreadToChat(key, id);
		const made = { id: "old", version: 1, comments: [{ id: "c-old", body: "Tighten it", author: ME, clientId: await versionClientId(id, 1), deleted: false }, { id: "c-sam", body: "Which part?", author: { id: "u-2", name: "Sam" }, clientId: "k", deleted: false }] };
		expect(await carryLocalThreads(fakeClient(undefined, 2, [made]).client, "link-1", key, EMPTY)).toEqual({ carried: 1, failed: 0, partial: 0 });
		expect(useArtifactCommentsStore.getState().pending[key]?.comments[0]?.feedback).toBe("Me: Tighten it\n\nMe: And the intro\n\nSam: Which part?");
	});

	it("keeps all the source a chat note quotes when its thread moves, though the link gets the start of it", async () => {
		const store = useArtifactCommentsStore.getState();
		const code = Array.from({ length: 11 }, (_line, at) => `Line ${at + 10} of the plan.`).join("\n");
		const id = store.addThread(key, owner, { place: { kind: "line", line: 10, endLine: 20, code }, body: "Tighten it" });
		store.addThreadToChat(key, id);
		expect(await carryLocalThreads(fakeClient().client, "link-1", key, EMPTY)).toEqual({ carried: 1, failed: 0, partial: 0 });
		expect(useArtifactCommentsStore.getState().pending[key]?.comments[0]?.feedback).toContain("Line 20 of the plan.");
	});

	it("edits nothing when the link already has the same text", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, id, "And the intro");
		const { client, editArtifactShareComment } = fakeClient();
		await carryLocalThreads(client, "link-1", key, EMPTY);
		expect(editArtifactShareComment).not.toHaveBeenCalled();
	});
});

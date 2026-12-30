import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseArtifactCommentBatch, parseArtifactCommentMessage } from "../../shared/artifact-comment-batch";
import { releaseCarriedArtifactComments, settleCarriedArtifactComments, takeSessionArtifactComments } from "../components/chat/ArtifactNotesCards";
import { artifactRenameContext, listArtifactPaths } from "../lib/artifact-note-paths";
import { artifactCommentsKey, deliveredThreads, threadNoteText, useArtifactCommentsStore, type PendingArtifactComment } from "./artifact-comments-store";

/** The comments on one artifact that can be sent now: saved, and not already on their way. */
function unsentArtifactComments(state: ReturnType<typeof useArtifactCommentsStore.getState>, key: string): PendingArtifactComment[] {
	return (state.pending[key]?.comments ?? []).filter((comment) => !state.sending.includes(comment.id));
}

const key = artifactCommentsKey("session-1", "notes.md");
const notes = { sessionId: "session-1", path: "notes.md", name: "notes.md" };
const STORAGE_KEY = "ao.artifactComments.v2";
const LEGACY_STORAGE_KEY = "ao.artifactComments.pending";

function saved(): Record<string, { sessionId: string; path: string; name: string; artifactId?: string; comments: { feedback: string }[] }> {
	return JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}").artifacts ?? {};
}

/** The store as a fresh start of the app reads it from disk. */
async function restart() {
	vi.resetModules();
	const fresh = await import("./artifact-comments-store");
	return fresh.useArtifactCommentsStore.getState();
}

describe("artifact comments store", () => {
	beforeEach(() => {
		window.localStorage.clear();
		useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
	});

	it("drops an unpublished file's link-thread notes, but one a message carries or holds, and its own notes", () => {
		const store = useArtifactCommentsStore.getState();
		const key = artifactCommentsKey("sess-drop", "plan.md");
		const owner = { sessionId: "sess-drop", path: "plan.md", name: "plan.md" };
		const linkThread = (id: string) => ({ id, place: { kind: "file" as const }, createdAt: "2026-12-21T00:00:00Z", comments: [{ id: `c-${id}`, body: `Body ${id}`, createdAt: "2026-12-21T00:00:00Z", author: "Sam" }] });
		for (const id of ["gone", "going", "held", "other"]) store.addSharedThreadToChat(key, owner, linkThread(id));
		store.add(key, owner, { place: { kind: "file" }, feedback: "Mine" });
		const noteOf = (threadId: string) => useArtifactCommentsStore.getState().pending[key]!.comments.find((note) => note.threadId === threadId)!.id;
		store.markSending([noteOf("going")]);
		store.setShown({ key, id: "gone" });

		store.dropSharedNotes(key, new Set([noteOf("held")]));
		const left = useArtifactCommentsStore.getState().pending[key]!.comments;
		expect(left.map((note) => note.threadId ?? note.feedback)).toEqual(["going", "held", "Mine"]);
		expect(useArtifactCommentsStore.getState().shown).toBeNull();

		// A card shown for something else stays.
		store.addSharedThreadToChat(key, owner, linkThread("again"));
		store.setShown({ key, id: "elsewhere" });
		store.dropSharedNotes(key);
		expect(useArtifactCommentsStore.getState().shown).toEqual({ key, id: "elsewhere" });
	});

	it("brings a link note back from a failed send as the link has it now, or not at all once its thread or link is gone", () => {
		const store = useArtifactCommentsStore.getState();
		const key = artifactCommentsKey("sess-release", "plan.md");
		const owner = { sessionId: "sess-release", path: "plan.md", name: "plan.md" };
		const linkThread = (id: string, body = `Body ${id}`) => ({ id, place: { kind: "file" as const }, createdAt: "2026-12-21T00:00:00Z", comments: [{ id: `c-${id}`, body, createdAt: "2026-12-21T00:00:00Z", author: "Sam" }] });
		const notes = () => useArtifactCommentsStore.getState().pending[key]?.comments ?? [];
		for (const id of ["edited", "deleted"]) store.addSharedThreadToChat(key, owner, linkThread(id));
		const ids = notes().map((note) => note.id);
		store.markSending(ids);
		store.syncSharedNotes(key, [linkThread("edited", "New text")], true);
		expect(notes().map((note) => note.feedback)).toEqual(["Sam: Body edited", "Sam: Body deleted"]);
		store.unmarkSending(ids);
		expect(notes().map((note) => note.feedback)).toEqual(["Sam: New text"]);

		// An older version's thread that was not read is not taken for a deleted one.
		store.markSending([ids[0]!]);
		store.syncSharedNotes(key, [], false);
		store.unmarkSending([ids[0]!]);
		expect(notes()).toHaveLength(1);

		store.markSending([ids[0]!]);
		store.dropSharedNotes(key);
		expect(notes()).toHaveLength(1);
		store.unmarkSending([ids[0]!]);
		expect(notes()).toEqual([]);
	});

	it("keeps a moved chart comment's signature until its thread or link is gone", () => {
		const store = useArtifactCommentsStore.getState();
		const move = (path: string, id: string) => {
			const key = artifactCommentsKey("sess-chart", path);
			const from = store.addThread(key, { sessionId: "sess-chart", path, name: path }, { place: { kind: "described", where: "the picked canvas", path: "body>canvas:1", signature: "canvas#orders" }, body: "Label it" });
			const thread = { id, place: { kind: "file" as const }, createdAt: "2026-12-22T00:00:00Z", comments: [{ id: `c-${id}`, body: "Label it", createdAt: "2026-12-22T00:00:00Z" }] };
			store.moveThreadToLink(key, from, thread);
			return { key, thread };
		};
		const kept = () => Object.keys(JSON.parse(localStorage.getItem("ao.artifactComments.elements") ?? "{}"));
		const one = move("one.html", "t1");
		const two = move("two.html", "t2");
		expect(kept()).toEqual(["t1", "t2"]);
		const now = vi.spyOn(Date, "now");
		// A read begun before the thread was made lacks it, and one of the current version alone may.
		store.syncSharedNotes(one.key, [], true);
		const began = Date.now();
		now.mockReturnValue(began + 120_000);
		store.syncSharedNotes(one.key, [], true, began - 1);
		store.syncSharedNotes(one.key, [], false);
		store.syncSharedNotes(one.key, [one.thread], true);
		expect(kept()).toEqual(["t1", "t2"]);
		store.syncSharedNotes(one.key, [], true);
		expect(kept()).toEqual(["t2"]);
		store.dropSharedNotes(two.key);
		expect(kept()).toEqual([]);
		now.mockRestore();
	});

	it("keeps a moved thread's chat note until a read begun after the move lacks the thread, also when its message fails", () => {
		const store = useArtifactCommentsStore.getState();
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
		const move = (path: string) => {
			const key = artifactCommentsKey("sess-moved", path);
			store.syncSharedNotes(key, [], true, 900);
			const from = store.addThread(key, { sessionId: "sess-moved", path, name: path }, { place: { kind: "file" }, body: "Tighten it" });
			store.addThreadToChat(key, from);
			const [note] = useArtifactCommentsStore.getState().pending[key]!.comments;
			const moved = { id: `link-${path}`, place: { kind: "file" as const }, createdAt: "2026-12-22T00:00:00Z", comments: [{ id: `c-${path}`, body: "Tighten it", createdAt: "2026-12-22T00:00:00Z", author: "Me" }] };
			return { key, note: note!.id, move: () => store.moveThreadToLink(key, from, moved), notes: () => (useArtifactCommentsStore.getState().pending[key]?.comments ?? []).map((item) => item.threadId) };
		};
		const waiting = move("waiting.md");
		waiting.move();
		store.syncSharedNotes(waiting.key, [], true, 900);
		expect(waiting.notes()).toEqual(["link-waiting.md"]);
		store.syncSharedNotes(waiting.key, [], true, 1_100);
		expect(waiting.notes()).toEqual([]);

		const going = move("going.md");
		store.markSending([going.note]);
		going.move();
		store.unmarkSending([going.note]);
		expect(going.notes()).toEqual(["link-going.md"]);
		now.mockRestore();
	});

	it("keeps what an unfinished Send N delivered of a thread when it moves", () => {
		const store = useArtifactCommentsStore.getState();
		const from = store.addThread(key, notes, { place: { kind: "file" }, body: "Tighten it" });
		deliveredThreads.set(from, "Tighten it");
		store.moveThreadToLink(key, from, { id: "t1", place: { kind: "file" }, createdAt: "", comments: [{ id: "c1", body: "Tighten it", createdAt: "", author: "Me" }] });
		expect([...deliveredThreads]).toEqual([["t1", "Me: Tighten it"]]);
		deliveredThreads.clear();

		// A reply someone left on the link the agent does not have: the thread still goes.
		const replied = store.addThread(key, notes, { place: { kind: "file" }, body: "Shorten it" });
		deliveredThreads.set(replied, "Shorten it");
		const there = { id: "t2", place: { kind: "file" as const }, createdAt: "", comments: [{ id: "c2", body: "Shorten it", createdAt: "", author: "Me" }, { id: "c3", body: "By how much?", createdAt: "", author: "Sam" }] };
		store.moveThreadToLink(key, replied, there);
		expect(deliveredThreads.get("t2")).not.toBe(threadNoteText(there));
		deliveredThreads.clear();
	});

	it("shows no thread once it is resolved, deleted or moved to a page", () => {
		const store = useArtifactCommentsStore.getState();
		const key = artifactCommentsKey("sess-shown", "plan.md");
		const owner = { sessionId: "sess-shown", path: "plan.md", name: "plan.md" };
		const add = () => store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		const other = add();
		for (const end of [(id: string) => store.setThreadResolved(key, id, true), (id: string) => store.deleteThread(key, id), (id: string) => store.moveThreadToLink(key, id, { ...useArtifactCommentsStore.getState().pending[key]!.threads!.find((thread) => thread.id === id)!, id: `link-${id}` })]) {
			const id = add();
			store.setShown({ key, id });
			store.replyThread(key, id, "Still open");
			store.setThreadResolved(key, other, true);
			store.setThreadResolved(key, other, false);
			expect(useArtifactCommentsStore.getState().shown).toEqual({ key, id });
			end(id);
			expect(useArtifactCommentsStore.getState().shown).toBeNull();
		}
	});

	it("gives notes back after a failed send with what changed on their threads meanwhile", () => {
		const store = useArtifactCommentsStore.getState();
		const edited = store.addThread(key, notes, { place: { kind: "file" }, body: "Shorter." });
		const deleted = store.addThread(key, notes, { place: { kind: "file" }, body: "Drop the intro." });
		store.addThreadToChat(key, edited);
		store.addThreadToChat(key, deleted);
		const ids = useArtifactCommentsStore.getState().pending[key]!.comments.map((comment) => comment.id);
		store.markSending(ids);
		store.editThreadComment(key, edited, useArtifactCommentsStore.getState().pending[key]!.threads![0]!.comments[0]!.id, "Much shorter.");
		store.deleteThread(key, deleted);
		// On their way, they keep the text they were sent with.
		expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((comment) => comment.feedback)).toEqual(["Shorter.", "Drop the intro."]);

		store.unmarkSending(ids);
		expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((comment) => comment.feedback)).toEqual(["Much shorter."]);
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
	});

	it("keeps comments per artifact, in order, across a restart", async () => {
		const { add } = useArtifactCommentsStore.getState();
		add(key, notes, { place: { kind: "selection", quote: "Intro" }, feedback: "Shorter." });
		add(key, notes, { place: { kind: "file" }, feedback: "Add a summary.", stamp: "2026-12-13T10:00:00Z" });
		add(artifactCommentsKey("session-1", "other.md"), { ...notes, path: "other.md", name: "other.md" }, { place: { kind: "file" }, feedback: "Elsewhere." });
		expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((comment) => comment.feedback)).toEqual(["Shorter.", "Add a summary."]);
		expect(saved()[key]?.comments).toHaveLength(2);
		const state = await restart();
		expect(state.pending[key]).toMatchObject({ sessionId: "session-1", path: "notes.md", name: "notes.md" });
		expect(state.pending[key]?.comments.map((comment) => [comment.feedback, comment.stamp])).toEqual([["Shorter.", undefined], ["Add a summary.", "2026-12-13T10:00:00Z"]]);
	});

	it("keys an artifact by its identity once AO tracks it, and by its path before", () => {
		expect(artifactCommentsKey("s", "a.md", undefined, "art-1")).toBe(artifactCommentsKey("s", "renamed.md", undefined, "art-1"));
		expect(artifactCommentsKey("s", "a.md")).not.toBe(artifactCommentsKey("s", "a.md", undefined, "art-1"));
		expect(artifactCommentsKey("s", "a.md", "host-a")).not.toBe(artifactCommentsKey("s", "a.md", "host-b"));
	});

	it("moves comments kept by an earlier version to the new place, once, by path", async () => {
		const legacyKey = ["host-1", "session-1", "docs/notes.md"].join("\u0000");
		window.localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify({
			[legacyKey]: { name: "notes.md", comments: [{ id: "c1", place: { kind: "line", line: 3 }, feedback: "Typo.", createdAt: "2026-12-01T00:00:00Z" }] },
			// Not a key it ever wrote, and a comment with no place: both left behind.
			bogus: { name: "x", comments: [{ id: "c2", place: { kind: "file" }, feedback: "x", createdAt: "x" }] },
			[["", "session-2", "a.md"].join("\u0000")]: { name: "a.md", comments: [{ id: "c3", feedback: "no place", createdAt: "x" }] },
		}));
		const state = await restart();
		const moved = artifactCommentsKey("session-1", "docs/notes.md", "host-1");
		expect(Object.keys(state.pending)).toEqual([moved]);
		expect(state.pending[moved]).toMatchObject({ sessionId: "session-1", hostId: "host-1", path: "docs/notes.md", name: "notes.md" });
		expect(window.localStorage.getItem(LEGACY_STORAGE_KEY)).toBeNull();
		expect(saved()[moved]?.comments.map((comment) => comment.feedback)).toEqual(["Typo."]);
	});

	it("keeps a saved line note's range only where its last line follows its first", async () => {
		const key = artifactCommentsKey("session-1", "app.ts");
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 2, artifacts: { [key]: { sessionId: "session-1", path: "app.ts", name: "app.ts", comments: [
			{ id: "r1", place: { kind: "line", line: 2, endLine: 4, code: "two();" }, feedback: "Range", createdAt: "2026-12-01T00:00:00Z" },
			{ id: "r2", place: { kind: "line", line: 5 }, feedback: "Single", createdAt: "2026-12-01T00:00:00Z" },
			{ id: "r3", place: { kind: "line", line: 5, endLine: 5 }, feedback: "Same line", createdAt: "2026-12-01T00:00:00Z" },
			{ id: "r4", place: { kind: "line", line: 5, endLine: 3 }, feedback: "Backwards", createdAt: "2026-12-01T00:00:00Z" },
			{ id: "r5", place: { kind: "line", line: 5, endLine: "7" }, feedback: "Not a number", createdAt: "2026-12-01T00:00:00Z" },
		] } } }));
		const state = await restart();
		expect(state.pending[key]?.comments.map((comment) => comment.id)).toEqual(["r1", "r2"]);
	});

	it("reads a saved picked element with or without its path and signature", async () => {
		const key = artifactCommentsKey("session-1", "page.html");
		const places = [{ kind: "described", where: "the picked canvas" }, { kind: "described", where: "the picked canvas", path: "body>canvas:1" }, { kind: "described", where: "the picked canvas", path: "body>canvas:1", signature: "canvas#orders" }, { kind: "described", where: "the picked canvas", path: 1 }, { kind: "described", where: "the picked canvas", signature: 1 }];
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 3, artifacts: { [key]: { sessionId: "session-1", path: "page.html", name: "page.html", comments: [], threads: places.map((place, index) => ({ id: `t${index}`, place, createdAt: "2026-12-01T00:00:00Z", comments: [{ id: `c${index}`, body: "Label the axis.", createdAt: "2026-12-01T00:00:00Z" }] })) } } }));
		const state = await restart();
		expect(state.pending[key]?.threads?.map((thread) => thread.place)).toEqual(places.slice(0, 3));
	});

	it("gives each note an earlier version saved its own thread on the file, still in the chat box, once", async () => {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 2, artifacts: { [key]: { ...notes, comments: [
			{ id: "n1", place: { kind: "selection", quote: "Intro" }, feedback: "Shorter.", createdAt: "2026-12-01T00:00:00Z" },
			{ id: "n2", place: { kind: "file" }, feedback: "Add a summary.", createdAt: "2026-12-01T00:01:00Z" },
		] } } }));
		const state = await restart();
		const artifact = state.pending[key]!;
		expect(artifact.threads?.map((thread) => [thread.place, thread.comments.map((comment) => comment.body)])).toEqual([
			[{ kind: "selection", quote: "Intro" }, ["Shorter."]],
			[{ kind: "file" }, ["Add a summary."]],
		]);
		expect(artifact.comments.map((note) => [note.id, note.threadId])).toEqual([["n1", artifact.threads![0]!.id], ["n2", artifact.threads![1]!.id]]);
		expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!).version).toBe(3);
		// Read again, the threads are not made twice.
		expect((await restart()).pending[key]?.threads).toHaveLength(2);
	});

	it("comes back from a restart mid-send with each note as its thread reads now, and none for a deleted thread", async () => {
		const store = useArtifactCommentsStore.getState();
		const edited = store.addThread(key, notes, { place: { kind: "file" }, body: "Before" });
		const deleted = store.addThread(key, notes, { place: { kind: "file" }, body: "Deleted" });
		store.addThreadToChat(key, edited);
		store.addThreadToChat(key, deleted);
		store.markSending(useArtifactCommentsStore.getState().pending[key]!.comments.map((note) => note.id));
		store.editThreadComment(key, edited, useArtifactCommentsStore.getState().pending[key]!.threads![0]!.comments[0]!.id, "After");
		store.deleteThread(key, deleted);
		expect(useArtifactCommentsStore.getState().pending[key]!.comments.map((note) => note.feedback)).toEqual(["Before", "Deleted"]);

		expect((await restart()).pending[key]!.comments.map((note) => note.feedback)).toEqual(["After"]);
	});

	it("comes back from a restart with no list for a file whose only thread was deleted mid-send", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, notes, { place: { kind: "file" }, body: "Deleted" });
		store.addThreadToChat(key, id);
		store.markSending(useArtifactCommentsStore.getState().pending[key]!.comments.map((note) => note.id));
		store.deleteThread(key, id);
		expect((await restart()).pending).toEqual({});
	});

	it("keeps which threads the agent has across a restart, so none is sent twice, and reads threads saved without that", async () => {
		const store = useArtifactCommentsStore.getState();
		const sent = store.addThread(key, notes, { place: { kind: "file" }, body: "Tighten it" });
		store.addThreadToChat(key, sent);
		store.settle(useArtifactCommentsStore.getState().pending[key]!.comments.map((note) => note.id));
		const unsent = store.addThread(key, notes, { place: { kind: "file" }, body: "Add a summary" });

		const threads = (await restart()).pending[key]!.threads!;
		const fresh = await import("./artifact-comments-store");
		expect([...fresh.deliveredThreads]).toEqual([[sent, "Tighten it"]]);
		expect(threads.map((thread) => [thread.id, thread.sent?.text])).toEqual([[sent, "Tighten it"], [unsent, undefined]]);
		expect(Date.parse(threads[0]!.sent!.at)).not.toBeNaN();

		fresh.useArtifactCommentsStore.getState().replyThread(key, sent, "And the intro");
		const replied = fresh.useArtifactCommentsStore.getState().pending[key]!.threads![0]!;
		expect(fresh.deliveredThreads.get(sent)).not.toBe(fresh.threadNoteText(replied));
	});

	it("keeps an artifact's threads across a restart, with no notes in the chat box", async () => {
		const { addThread, replyThread, setThreadResolved } = useArtifactCommentsStore.getState();
		const id = addThread(key, notes, { place: { kind: "file" }, body: "Tighten it" });
		replyThread(key, id, "And the intro");
		setThreadResolved(key, id, true);
		const state = await restart();
		expect(state.pending[key]?.comments).toEqual([]);
		expect(state.pending[key]?.threads?.[0]).toMatchObject({ id, comments: [{ body: "Tighten it" }, { body: "And the intro" }] });
		expect(state.pending[key]?.threads?.[0]?.resolvedAt).toBeTruthy();
	});

	it("keeps the old copy when the new one cannot be written", async () => {
		const legacyKey = ["", "session-1", "notes.md"].join("\u0000");
		window.localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify({ [legacyKey]: { name: "notes.md", comments: [{ id: "c1", place: { kind: "file" }, feedback: "Keep.", createdAt: "2026-12-01T00:00:00Z" }] } }));
		const setItem = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const state = await restart();
			// Still in memory for this run, and still on disk for the next.
			expect(state.pending[artifactCommentsKey("session-1", "notes.md")]?.comments).toHaveLength(1);
			expect(window.localStorage.getItem(LEGACY_STORAGE_KEY)).not.toBeNull();
			setItem.mockRestore();
			// The next save that succeeds writes them in the new place, so the old copy goes then.
			state.add(artifactCommentsKey("session-1", "b.md"), { ...notes, path: "b.md", name: "b.md" }, { place: { kind: "file" }, feedback: "Later." });
			expect(window.localStorage.getItem(LEGACY_STORAGE_KEY)).toBeNull();
			expect(Object.keys(saved())).toHaveLength(2);
		} finally {
			setItem.mockRestore();
			warn.mockRestore();
		}
	});

	it("keeps both lists when old keys name this computer two ways", async () => {
		const comment = (id: string, feedback: string) => ({ id, place: { kind: "file" }, feedback, createdAt: "2026-12-01T00:00:00Z" });
		window.localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify({
			["\u0000session-1\u0000notes.md"]: { name: "notes.md", comments: [comment("c1", "Unset host."), comment("c2", "Both.")] },
			["local\u0000session-1\u0000notes.md"]: { name: "notes.md", comments: [comment("c2", "Both, again."), comment("c3", "Local host.")] },
		}));
		expect(Object.values((await restart()).pending).map((entry) => entry.comments.map((note) => note.feedback))).toEqual([["Unset host.", "Both.", "Local host."]]);
	});

	it("reads past malformed saved data, keeping what is whole", async () => {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 2, artifacts: {
			ok: { sessionId: "session-1", path: "notes.md", name: "notes.md", comments: [
				{ id: "c1", place: { kind: "file" }, feedback: "Whole.", createdAt: "2026-12-01T00:00:00Z" },
				{ id: "c2", place: { kind: "line" }, feedback: "No line number.", createdAt: "2026-12-01T00:00:00Z" },
				{ id: "c1", place: { kind: "file" }, feedback: "Same id again.", createdAt: "2026-12-01T00:00:00Z" },
			] },
			noSession: { path: "x.md", name: "x.md", comments: [{ id: "c3", place: { kind: "file" }, feedback: "x", createdAt: "x" }] },
			notAnObject: 7,
		} }));
		expect(Object.values((await restart()).pending).map((entry) => entry.comments.map((comment) => comment.feedback))).toEqual([["Whole."]]);
		window.localStorage.setItem(STORAGE_KEY, "not json");
		window.localStorage.setItem(LEGACY_STORAGE_KEY, "[1, 2]");
		expect((await restart()).pending).toEqual({});
	});

	it("points comment mode and an open note at a list's new place", () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.add(key, notes, { place: { kind: "file" }, feedback: "Moving." });
		store.setShown({ key, id });
		store.setPicking(key);
		const byId = artifactCommentsKey("session-1", "notes.md", undefined, "art-1");
		store.adopt(byId, { ...notes, artifactId: "art-1" }, [key]);
		expect(useArtifactCommentsStore.getState()).toMatchObject({ shown: { key: byId, id }, pickingFor: byId });
	});

	it("changes a note's text where it is kept, and nothing when it is the same", () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.add(key, notes, { place: { kind: "file" }, feedback: "Before." });
		store.update(key, id, "After.");
		expect(saved()[key]?.comments.map((comment) => comment.feedback)).toEqual(["After."]);
		const state = useArtifactCommentsStore.getState();
		state.update(key, id, "After.");
		state.update(key, "missing", "x");
		expect(useArtifactCommentsStore.getState()).toBe(state);
	});

	it("moves a file's comments to its identity, and after a rename keeps them with it", () => {
		const store = useArtifactCommentsStore.getState();
		const byPath = artifactCommentsKey("session-1", "draft.md");
		const old = artifactCommentsKey("session-1", "old.md");
		store.add(byPath, { ...notes, path: "draft.md", name: "draft.md" }, { place: { kind: "file" }, feedback: "Before tracking." });
		store.add(old, { ...notes, path: "old.md", name: "old.md" }, { place: { kind: "file" }, feedback: "Before the rename." });
		store.add(artifactCommentsKey("session-2", "old.md"), { ...notes, sessionId: "session-2", path: "old.md", name: "old.md" }, { place: { kind: "file" }, feedback: "Another session's." });
		store.setPicking(old);
		const byId = artifactCommentsKey("session-1", "draft.md", undefined, "art-1");
		store.adopt(byId, { ...notes, artifactId: "art-1", path: "draft.md", name: "draft.md" }, [byPath, old]);
		const state = useArtifactCommentsStore.getState();
		expect(state.pending[byId]?.comments.map((comment) => comment.feedback)).toEqual(["Before tracking.", "Before the rename."]);
		expect(state.pending[byPath]).toBeUndefined();
		expect(state.pending[old]).toBeUndefined();
		expect(state.pickingFor).toBe(byId);
		expect(state.pending[artifactCommentsKey("session-2", "old.md")]).toBeDefined();
		// Renamed again: the same list, under its new name.
		store.adopt(byId, { ...notes, artifactId: "art-1", path: "final.md", name: "final.md" }, []);
		expect(useArtifactCommentsStore.getState().pending[byId]).toMatchObject({ path: "final.md", name: "final.md" });
		expect(saved()[byId]).toMatchObject({ path: "final.md", artifactId: "art-1" });
	});

	it("leaves the state alone when there is nothing to move", () => {
		const before = useArtifactCommentsStore.getState();
		before.adopt(artifactCommentsKey("session-1", "x.md", undefined, "art-9"), { ...notes, artifactId: "art-9", path: "x.md", name: "x.md" }, [artifactCommentsKey("session-1", "x.md")]);
		expect(useArtifactCommentsStore.getState()).toBe(before);
	});

	it("drops a deleted file's comments by its identity, wherever its list last saw it", () => {
		const store = useArtifactCommentsStore.getState();
		const byId = artifactCommentsKey("session-1", "draft.md", undefined, "art-1");
		store.add(byId, { ...notes, artifactId: "art-1", path: "draft.md", name: "draft.md" }, { place: { kind: "file" }, feedback: "Renamed since." });
		// A new file at the old path, not tracked yet, keeps its own.
		const newcomer = artifactCommentsKey("session-1", "draft.md");
		store.add(newcomer, { ...notes, path: "draft.md", name: "draft.md" }, { place: { kind: "file" }, feedback: "The new draft's." });
		store.pruneArtifact("session-1", "final.md", undefined, "art-1");
		expect(Object.keys(useArtifactCommentsStore.getState().pending)).toEqual([newcomer]);
		// Deleting the untracked file by its path leaves nothing.
		store.pruneArtifact("session-1", "draft.md");
		expect(useArtifactCommentsStore.getState().pending).toEqual({});
	});

	it("keeps notes kept by a path another file was renamed from when the file there now is deleted", () => {
		const store = useArtifactCommentsStore.getState();
		// Notes on old.md from before AO tracked files: A moved to new.md, and B now has old.md.
		const legacy = artifactCommentsKey("session-1", "old.md");
		store.add(legacy, { sessionId: "session-1", path: "old.md", name: "old.md" }, { place: { kind: "file" }, feedback: "Whose?" });
		const files = [{ id: "art-a", path: "new.md", previousPaths: ["old.md"] }, { id: "art-b", path: "old.md" }];
		const shared = artifactRenameContext(files[1]!, listArtifactPaths(files)).pathShared;
		expect(shared).toBe(true);
		store.pruneArtifact("session-1", "old.md", undefined, "art-b", shared);
		expect(useArtifactCommentsStore.getState().pending[legacy]).toBeDefined();
		store.pruneArtifact("session-1", "old.md", undefined, "art-b");
		expect(useArtifactCommentsStore.getState().pending[legacy]).toBeUndefined();
	});

	it("names a tracked file's notes as its session now lists it, renamed with no view open", () => {
		const store = useArtifactCommentsStore.getState();
		const tracked = artifactCommentsKey("session-1", "draft.md", undefined, "art-1");
		store.add(tracked, { sessionId: "session-1", artifactId: "art-1", path: "draft.md", name: "draft.md" }, { place: { kind: "file" }, feedback: "Tighten it." });
		const untracked = artifactCommentsKey("session-1", "loose.md");
		store.add(untracked, { sessionId: "session-1", path: "loose.md", name: "loose.md" }, { place: { kind: "file" }, feedback: "Keep." });
		store.follow("session-1", undefined, [{ id: "art-1", path: "final.md", name: "final.md" }, { path: "loose.md", name: "loose.md" }]);
		const { pending } = useArtifactCommentsStore.getState();
		expect(pending[tracked]).toMatchObject({ path: "final.md", name: "final.md" });
		expect(pending[untracked]).toMatchObject({ path: "loose.md" });
		expect(saved()[tracked]?.path).toBe("final.md");
		const carried = takeSessionArtifactComments("session-1", undefined, "", 64 * 1024)!;
		expect(parseArtifactCommentMessage(carried.text)?.batches.map((batch) => batch.path)).toEqual(["final.md", "loose.md"]);
	});

	it("takes a path a file was renamed from only while no other file was renamed from it too", () => {
		const files = [{ id: "art-x", path: "x.html", previousPaths: ["draft.html"] }, { id: "art-y", path: "y.html", previousPaths: ["draft.html"] }, { id: "art-z", path: "z.html", previousPaths: ["zed.html"] }];
		const listed = listArtifactPaths(files);
		expect(artifactRenameContext(files[0]!, listed).previousPaths).toEqual([]);
		expect(artifactRenameContext(files[2]!, listed).previousPaths).toEqual(["zed.html"]);
	});

	it("names this computer the same way whether a view says local or nothing", () => {
		expect(artifactCommentsKey("s", "a.md", "local")).toBe(artifactCommentsKey("s", "a.md"));
		const store = useArtifactCommentsStore.getState();
		store.add(artifactCommentsKey("s", "a.md", "local"), { sessionId: "s", hostId: "local", path: "a.md", name: "a.md" }, { place: { kind: "file" }, feedback: "x" });
		expect(useArtifactCommentsStore.getState().pending[artifactCommentsKey("s", "a.md")]?.hostId).toBeUndefined();
		store.pruneSession("s", "local");
		expect(useArtifactCommentsStore.getState().pending).toEqual({});
	});

	it("drops a deleted session's comments, and a deleted file's", () => {
		const store = useArtifactCommentsStore.getState();
		store.add(key, notes, { place: { kind: "file" }, feedback: "Mine." });
		const other = artifactCommentsKey("session-1", "b.md", undefined, "art-2");
		store.add(other, { ...notes, artifactId: "art-2", path: "b.md", name: "b.md" }, { place: { kind: "file" }, feedback: "Also mine." });
		const remote = artifactCommentsKey("session-1", "notes.md", "host-1");
		store.add(remote, { ...notes, hostId: "host-1" }, { place: { kind: "file" }, feedback: "Same session id, another host." });
		store.pruneArtifact("session-1", "b.md");
		expect(useArtifactCommentsStore.getState().pending[other]).toBeUndefined();
		expect(useArtifactCommentsStore.getState().pending[key]).toBeDefined();
		store.setPicking(key);
		store.pruneSession("session-1");
		const state = useArtifactCommentsStore.getState();
		expect(state.pending[key]).toBeUndefined();
		expect(state.pickingFor).toBeNull();
		expect(state.pending[remote]).toBeDefined();
		expect(Object.keys(saved())).toEqual([remote]);
	});

	it("keeps a comment held for a chat message's retry when its whole thread goes to the chat box", () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, notes, { place: { kind: "file" }, body: "One" })!;
		store.replyThread(key, id, "Two");
		const first = useArtifactCommentsStore.getState().pending[key]!.threads![0]!.comments[0]!.id;
		store.addThreadToChat(key, id, first);
		const held = useArtifactCommentsStore.getState().pending[key]!.comments[0]!.id;
		store.addThreadToChat(key, id, undefined, new Set([held]));
		expect(useArtifactCommentsStore.getState().pending[key]!.comments.map((note) => note.id)).toContain(held);
	});

	it("puts a whole thread in the chat box in place of its replies already there", () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, notes, { place: { kind: "file" }, body: "Shorter" })!;
		store.replyThread(key, id, "And simpler");
		const reply = useArtifactCommentsStore.getState().pending[key]!.threads![0]!.comments[1]!.id;
		store.addThreadToChat(key, id, reply);
		store.addThreadToChat(key, id);
		expect(useArtifactCommentsStore.getState().pending[key]!.comments.map((note) => [note.commentId ?? null, note.feedback])).toEqual([[null, "Shorter\n\nAnd simpler"]]);
	});

	it("carries a thread longer than one comment takes whole, as several comments on its place", () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, notes, { place: { kind: "selection", quote: "Intro" }, body: "a".repeat(1000) })!;
		store.replyThread(key, id, "b".repeat(1000));
		store.replyThread(key, id, "c".repeat(1000));
		store.addThreadToChat(key, id);
		const carried = takeSessionArtifactComments("session-1", undefined, "");
		expect(carried?.ids).toHaveLength(1);
		for (const letter of ["a", "b", "c"]) expect(carried!.text).toContain(letter.repeat(1000));
		expect(parseArtifactCommentMessage(carried!.text)?.batch.comments.map((comment) => comment.feedback.slice(0, 13))).toEqual(["a".repeat(13), "(continued) b", "(continued) c"]);
	});

	it("carries every one of the session's notes in the next chat message, file by file", () => {
		const { add } = useArtifactCommentsStore.getState();
		const plan = artifactCommentsKey("session-1", "plan.md");
		add(key, notes, { place: { kind: "selection", quote: "Intro" }, feedback: "Shorter." });
		add(plan, { ...notes, path: "plan.md", name: "plan.md" }, { place: { kind: "line", line: 3 }, feedback: "Typo." });
		add(key, notes, { place: { kind: "selection", quote: "Outro" }, feedback: "" });
		// Another session's, and the same session id on another host, are not this chat's.
		const other = artifactCommentsKey("session-2", "notes.md");
		add(other, { ...notes, sessionId: "session-2" }, { place: { kind: "file" }, feedback: "Elsewhere." });
		const remote = artifactCommentsKey("session-1", "notes.md", "https://devbox");
		add(remote, { ...notes, hostId: "https://devbox" }, { place: { kind: "file" }, feedback: "On the devbox." });
		const carried = takeSessionArtifactComments("session-1", undefined, "Please fix these.")!;
		const read = parseArtifactCommentMessage(carried.text);
		expect(read?.batches.map((batch) => [batch.path, batch.comments.map((comment) => comment.feedback)])).toEqual([["notes.md", ["Shorter.", ""]], ["plan.md", ["Typo."]]]);
		expect(read?.message).toBe("Please fix these.");
		// On their way: out of the chat box, still saved until the message is accepted.
		expect(unsentArtifactComments(useArtifactCommentsStore.getState(), key)).toEqual([]);
		expect(saved()[key]?.comments).toHaveLength(2);
		settleCarriedArtifactComments(carried);
		expect(Object.keys(useArtifactCommentsStore.getState().pending).sort()).toEqual([other, remote].sort());
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
	});

	it("sends one file's notes as that file's message, as before", () => {
		useArtifactCommentsStore.getState().add(key, notes, { place: { kind: "file" }, feedback: "Shorter overall." });
		const carried = takeSessionArtifactComments("session-1", "local", "")!;
		expect(parseArtifactCommentBatch(carried.text)?.comments.map((comment) => comment.feedback)).toEqual(["Shorter overall."]);
	});

	it("puts the notes back in the chat box when their message does not go", () => {
		useArtifactCommentsStore.getState().add(key, notes, { place: { kind: "file" }, feedback: "Keep me." });
		const carried = takeSessionArtifactComments("session-1", undefined, "")!;
		// Not offered to a second message while the first is on its way.
		expect(takeSessionArtifactComments("session-1", undefined, "again")).toBeNull();
		releaseCarriedArtifactComments(carried);
		expect(unsentArtifactComments(useArtifactCommentsStore.getState(), key).map((comment) => comment.feedback)).toEqual(["Keep me."]);
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
	});

	it("settles notes whose list moved while their message was on its way", () => {
		useArtifactCommentsStore.getState().add(key, notes, { place: { kind: "file" }, feedback: "Renamed mid-send." });
		const carried = takeSessionArtifactComments("session-1", undefined, "")!;
		const byId = artifactCommentsKey("session-1", "notes.md", undefined, "art-1");
		useArtifactCommentsStore.getState().adopt(byId, { ...notes, artifactId: "art-1" }, [key]);
		settleCarriedArtifactComments(carried);
		expect(useArtifactCommentsStore.getState().pending).toEqual({});
	});

	it("holds back notes a message awaiting its outcome carried, for that message's retry", () => {
		const { add } = useArtifactCommentsStore.getState();
		const first = add(key, notes, { place: { kind: "file" }, feedback: "Carried by the first." });
		add(key, notes, { place: { kind: "file" }, feedback: "Added since." });
		const carried = takeSessionArtifactComments("session-1", undefined, "", undefined, new Set([first]))!;
		expect(parseArtifactCommentBatch(carried.text)?.comments.map((comment) => comment.feedback)).toEqual(["Added since."]);
	});

	it("leaves the notes that do not fit for the next message, and carries none with a command", () => {
		const { add } = useArtifactCommentsStore.getState();
		for (const letter of ["a", "b", "c"]) add(key, notes, { place: { kind: "file" }, feedback: letter.repeat(1800) });
		expect(takeSessionArtifactComments("session-1", undefined, "/compact")).toBeNull();
		const carried = takeSessionArtifactComments("session-1", undefined, "", 4500)!;
		expect(parseArtifactCommentBatch(carried.text)?.comments.map((comment) => comment.feedback)).toEqual(["a".repeat(1800), "b".repeat(1800)]);
		expect(unsentArtifactComments(useArtifactCommentsStore.getState(), key).map((comment) => comment.feedback)).toEqual(["c".repeat(1800)]);
	});
});

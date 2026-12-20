import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseArtifactCommentBatch } from "../../shared/artifact-comment-batch";
import { sendArtifactComments } from "../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, artifactCommentsSessionKey, unsentArtifactComments, useArtifactCommentsStore } from "./artifact-comments-store";

const key = artifactCommentsKey("session-1", "notes.md");

describe("artifact comments store", () => {
	beforeEach(() => {
		window.localStorage.clear();
		useArtifactCommentsStore.setState({ pending: {}, sending: {}, focused: {}, focusStack: {}, reviewOpenFor: null });
	});

	it("keeps comments per artifact, in order, across a restart", () => {
		const { add } = useArtifactCommentsStore.getState();
		add(key, "notes.md", { place: { kind: "selection", quote: "Intro" }, feedback: "Shorter." });
		add(key, "notes.md", { place: { kind: "file" }, feedback: "Add a summary." });
		add(artifactCommentsKey("session-1", "other.md"), "other.md", { place: { kind: "file" }, feedback: "Elsewhere." });
		expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((comment) => comment.feedback)).toEqual(["Shorter.", "Add a summary."]);
		const saved = JSON.parse(window.localStorage.getItem("ao.artifactComments.pending") ?? "{}");
		expect(saved[key].comments).toHaveLength(2);
	});

	it("sends one artifact's comments as one message and empties its list", async () => {
		const { add } = useArtifactCommentsStore.getState();
		add(key, "notes.md", { place: { kind: "selection", quote: "Intro" }, feedback: "Shorter." });
		add(key, "notes.md", { place: { kind: "line", line: 3 }, feedback: "Typo." });
		const send = vi.fn(async (_message: string) => {});
		await sendArtifactComments(key, "notes.md", "notes.md", useArtifactCommentsStore.getState().pending[key]!.comments, send);
		expect(send).toHaveBeenCalledTimes(1);
		expect(parseArtifactCommentBatch(send.mock.calls[0]![0])?.comments).toHaveLength(2);
		expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined();
	});

	it("puts the comments back when the send fails", async () => {
		const { add } = useArtifactCommentsStore.getState();
		add(key, "notes.md", { place: { kind: "file" }, feedback: "Keep me." });
		const comments = useArtifactCommentsStore.getState().pending[key]!.comments;
		await expect(sendArtifactComments(key, "notes.md", "notes.md", comments, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
		expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((comment) => comment.feedback)).toEqual(["Keep me."]);
	});

	it("keeps comments saved while their send is in flight, hidden from any other send", async () => {
		const { add } = useArtifactCommentsStore.getState();
		add(key, "notes.md", { place: { kind: "file" }, feedback: "On its way." });
		const comments = useArtifactCommentsStore.getState().pending[key]!.comments;
		let accept!: () => void;
		const sending = sendArtifactComments(key, "notes.md", "notes.md", comments, () => new Promise<void>((resolve) => { accept = resolve; }));
		// Still on disk, so a restart now brings it back; not offered to a second send.
		expect(JSON.parse(window.localStorage.getItem("ao.artifactComments.pending") ?? "{}")[key].comments).toHaveLength(1);
		expect(unsentArtifactComments(useArtifactCommentsStore.getState(), key)).toEqual([]);
		accept();
		await sending;
		expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined();
		expect(JSON.parse(window.localStorage.getItem("ao.artifactComments.pending") ?? "{}")[key]).toBeUndefined();
	});

	it("splits a long batch into whole messages and keeps the comments of one that fails", async () => {
		const { add } = useArtifactCommentsStore.getState();
		for (const letter of ["a", "b", "c"]) add(key, "notes.md", { place: { kind: "file" }, feedback: letter.repeat(1800) });
		const comments = useArtifactCommentsStore.getState().pending[key]!.comments;
		const send = vi.fn(async (_message: string) => {}).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
		await expect(sendArtifactComments(key, "notes.md", "notes.md", comments, send)).rejects.toThrow("offline");
		expect(send).toHaveBeenCalledTimes(2);
		const first = parseArtifactCommentBatch(send.mock.calls[0]![0]);
		expect(first?.comments.map((comment) => comment.feedback)).toEqual(["a".repeat(1800), "b".repeat(1800)]);
		expect(unsentArtifactComments(useArtifactCommentsStore.getState(), key).map((comment) => comment.feedback)).toEqual(["c".repeat(1800)]);
	});

	it("gives the chat focus back to the view under one that closes", () => {
		const { holdFocus, releaseFocus } = useArtifactCommentsStore.getState();
		const session = artifactCommentsSessionKey("session-1");
		const file = Symbol("file");
		const page = Symbol("page");
		const send = async () => {};
		holdFocus(session, file, { key, path: "notes.md", name: "notes.md", send });
		holdFocus(session, page, { key, path: "notes.md", name: "notes.md (page)", send });
		expect(useArtifactCommentsStore.getState().focused[session]?.name).toBe("notes.md (page)");
		releaseFocus(session, page);
		expect(useArtifactCommentsStore.getState().focused[session]?.name).toBe("notes.md");
		releaseFocus(session, file);
		expect(useArtifactCommentsStore.getState().focused[session]).toBeUndefined();
	});
});

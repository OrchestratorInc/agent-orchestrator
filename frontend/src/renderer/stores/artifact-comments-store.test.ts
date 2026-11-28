import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseArtifactCommentBatch } from "../../shared/artifact-comment-batch";
import { sendArtifactComments } from "../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore } from "./artifact-comments-store";

const key = artifactCommentsKey("session-1", "notes.md");

describe("artifact comments store", () => {
	beforeEach(() => {
		window.localStorage.clear();
		useArtifactCommentsStore.setState({ pending: {}, focused: {}, reviewOpenFor: null });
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
});

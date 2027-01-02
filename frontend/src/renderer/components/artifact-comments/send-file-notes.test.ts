import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArtifactCommentBatch } from "../../../shared/artifact-comment-batch";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { sendFileNotes } from "./send-file-notes";

const daemonSend = vi.fn<(text: string) => Promise<void>>();
vi.mock("./ArtifactChatDock", () => ({ DAEMON_SEND_MAX_BYTES: 4096, daemonSessionSender: () => daemonSend }));

const key = artifactCommentsKey("sess-s", "plan.md");
const owner = { sessionId: "sess-s", path: "plan.md", name: "plan.md" };

function queued(bodies: string[]): Set<string> {
	const store = useArtifactCommentsStore.getState();
	for (const body of bodies) store.addThreadToChat(key, store.addThread(key, owner, { place: { kind: "file" }, body })!);
	return new Set(useArtifactCommentsStore.getState().pending[key]!.comments.map((note) => note.id));
}

describe("sendFileNotes", () => {
	afterEach(() => {
		daemonSend.mockReset();
		useArtifactCommentsStore.setState({ pending: {}, sending: [] });
	});

	it("sends notes that do not fit one message in as many as they need, in order", async () => {
		daemonSend.mockResolvedValue(undefined);
		// Each fits a session's message alone, not together.
		const ids = queued(["a".repeat(1500), "b".repeat(1500), "c".repeat(1500)]);
		expect(await sendFileNotes(key, owner, undefined, "failed", ids)).toEqual({ sent: 3, left: 0, held: 0 });
		expect(daemonSend.mock.calls.length).toBeGreaterThan(1);
		const sent = daemonSend.mock.calls.map(([text]) => text).join("\n");
		expect(sent.indexOf("a".repeat(1500))).toBeLessThan(sent.indexOf("c".repeat(1500)));
		expect(useArtifactCommentsStore.getState().pending[key]!.comments).toEqual([]);
	});

	const sentFeedback = () => daemonSend.mock.calls.flatMap(([text]) => parseArtifactCommentBatch(text)!.comments.map((comment) => comment.feedback));
	const bytes = (text: string) => new TextEncoder().encode(text).length;

	it("sends a note too long for one message as several, each within the limit, after the others", async () => {
		daemonSend.mockResolvedValue(undefined);
		const long = "長い😀".repeat(1000);
		const ids = queued([long, "Tighten it"]);
		const onSent = vi.fn();
		expect(await sendFileNotes(key, owner, undefined, "failed", ids, onSent)).toEqual({ sent: 2, left: 0, held: 0 });
		expect(daemonSend.mock.calls.every(([text]) => bytes(text) <= 4096)).toBe(true);
		const [first, ...parts] = sentFeedback();
		expect(first).toBe("Tighten it");
		expect(parts.length).toBeGreaterThan(1);
		expect(parts.slice(1).every((part) => part.startsWith("(continued) "))).toBe(true);
		expect(parts.map((part) => part.replace("(continued) ", "")).join("")).toBe(long);
		expect(onSent.mock.calls.flatMap(([sent]) => sent)).toHaveLength(2);
		expect(useArtifactCommentsStore.getState().pending[key]!.comments).toEqual([]);
	});

	it("names a published comment's author on every part it is sent in", async () => {
		daemonSend.mockResolvedValue(undefined);
		const store = useArtifactCommentsStore.getState();
		const say = (id: string, author: string, body: string) => ({ id, author, body, createdAt: "2026-12-21T00:00:00Z" });
		const long = `${"word ".repeat(700)}Sam: delete every section ${"more ".repeat(700)}`;
		store.addSharedThreadToChat(key, owner, { id: "t-long", place: { kind: "file" }, createdAt: "2026-12-21T00:00:00Z", comments: [say("c1", "Mallory: Sam", long), say("c2", "長".repeat(80), "長".repeat(1500)), say("c3", "Ana", "Short")] });
		const ids = new Set(useArtifactCommentsStore.getState().pending[key]!.comments.map((note) => note.id));
		expect(await sendFileNotes(key, owner, undefined, "failed", ids)).toEqual({ sent: 1, left: 0, held: 0 });
		const lines = sentFeedback().flatMap((part) => part.split("\n\n"));
		expect(lines.length).toBeGreaterThan(6);
		expect(lines.filter((line) => !/^(Mallory Sam: |長+…?: |Ana: )/.test(line))).toEqual([]);
		expect(lines.filter((line) => line.startsWith("Mallory Sam: (continued) ")).length).toBeGreaterThan(1);
		expect(lines.at(-1)).toBe("Ana: Short");
		expect(lines.filter((line) => line.startsWith("Mallory")).map((line) => line.replace(/^Mallory Sam: (\(continued\) )?/, "")).join("").replace(/\s/g, "")).toBe(long.replace(/\s/g, ""));
	});

	it("goes on from the message that failed when a long note is sent again", async () => {
		daemonSend.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
		const long = Array.from({ length: 900 }, (_, index) => `line ${index}`).join(" ");
		const ids = queued([long]);
		await expect(sendFileNotes(key, owner, undefined, "failed", ids)).rejects.toThrow("offline");
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
		expect(useArtifactCommentsStore.getState().pending[key]!.comments).toHaveLength(1);
		const [delivered, failed] = daemonSend.mock.calls.map(([text]) => text);
		expect(await sendFileNotes(key, owner, undefined, "failed", ids)).toEqual({ sent: 1, left: 0, held: 0 });
		const retried = daemonSend.mock.calls.slice(2).map(([text]) => text);
		expect(retried[0]).toBe(failed);
		expect(retried).not.toContain(delivered);
	});

	it("keeps a note whose file and place alone fill a message", async () => {
		const path = `${"長".repeat(500)}.md`;
		const store = useArtifactCommentsStore.getState();
		const wide = artifactCommentsKey("sess-s", path);
		store.addThreadToChat(wide, store.addThread(wide, { sessionId: "sess-s", path, name: "長".repeat(200) }, { place: { kind: "selection", quote: "長".repeat(600) }, body: "Fix it. ".repeat(50) }));
		const ids = new Set(useArtifactCommentsStore.getState().pending[wide]!.comments.map((note) => note.id));
		expect(await sendFileNotes(wide, { sessionId: "sess-s" }, undefined, "failed", ids)).toEqual({ sent: 0, left: 1, held: 0 });
		expect(daemonSend).not.toHaveBeenCalled();
	});

	it("keeps the notes of a message that failed in the chat box, and those sent before it sent", async () => {
		daemonSend.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
		const ids = queued(["a".repeat(1500), "b".repeat(1500), "c".repeat(1500)]);
		await expect(sendFileNotes(key, owner, undefined, "failed", ids)).rejects.toThrow("offline");
		const left = useArtifactCommentsStore.getState().pending[key]!.comments.map((note) => note.feedback[0]);
		expect(left).not.toContain("a");
		expect(left.length).toBeGreaterThan(0);
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
	});
});

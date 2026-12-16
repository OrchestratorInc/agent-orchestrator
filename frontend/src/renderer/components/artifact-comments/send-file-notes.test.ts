import { afterEach, describe, expect, it, vi } from "vitest";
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

	it("sends the file's other notes when one is too long for any message, which stays in the chat box", async () => {
		daemonSend.mockResolvedValue(undefined);
		const ids = queued(["長".repeat(1500), "Tighten it"]);
		expect(await sendFileNotes(key, owner, undefined, "failed", ids)).toEqual({ sent: 1, left: 1, held: 0 });
		expect(daemonSend).toHaveBeenCalledOnce();
		expect(daemonSend.mock.calls[0]![0]).toContain("Tighten it");
		expect(useArtifactCommentsStore.getState().pending[key]!.comments.map((note) => note.feedback)).toEqual(["長".repeat(1500)]);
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

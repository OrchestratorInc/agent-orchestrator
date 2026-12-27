import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArtifactCommentMessage } from "../../../shared/artifact-comment-batch";
import { artifactCommentsKey, useArtifactCommentsStore, type PendingArtifact } from "../../stores/artifact-comments-store";
import { useUiStore } from "../../stores/ui-store";
import { TooltipProvider } from "../ui/tooltip";
import { ArtifactNotesCards, openArtifactNote, sessionArtifactNotes, takeSessionArtifactComments, useSessionArtifactNotes } from "./ArtifactNotesCards";

const NOTES = artifactCommentsKey("sess-1", "notes.md");
const PLAN = artifactCommentsKey("sess-1", "docs/plan.md", undefined, "art-plan");
const REMOTE = artifactCommentsKey("sess-1", "notes.md", "host-2");
const OTHER = artifactCommentsKey("sess-2", "notes.md");

/** The session's notes: plan.md's first note is older than notes.md's, though notes.md was added to the store first. */
function seed(): Record<string, PendingArtifact> {
	const pending: Record<string, PendingArtifact> = {
		[NOTES]: {
			sessionId: "sess-1", path: "notes.md", name: "notes.md",
			comments: [
				{ id: "n1", createdAt: "2026-12-01T10:00:02Z", place: { kind: "selection", quote: "Cache the session list." }, feedback: "Use a TTL" },
				{ id: "n2", createdAt: "2026-12-01T10:00:03Z", place: { kind: "file" }, feedback: "Shorter overall" },
			],
		},
		[PLAN]: {
			sessionId: "sess-1", artifactId: "art-plan", path: "docs/plan.md", name: "plan.md",
			comments: [{ id: "p1", createdAt: "2026-12-01T10:00:01Z", place: { kind: "line", line: 4 }, feedback: "Done already", threadId: "tp1" }],
		},
		// Another host's session of the same id, and another session: not this chat's.
		[REMOTE]: { sessionId: "sess-1", hostId: "host-2", path: "notes.md", name: "notes.md", comments: [{ id: "r1", createdAt: "2026-12-01T09:00:00Z", place: { kind: "file" }, feedback: "Remote", threadId: "tr1" }] },
		[OTHER]: { sessionId: "sess-2", path: "notes.md", name: "notes.md", comments: [{ id: "o1", createdAt: "2026-12-01T09:00:00Z", place: { kind: "file" }, feedback: "Other" }] },
	};
	useArtifactCommentsStore.setState({ pending, sending: [], pickingFor: null, shown: null });
	return pending;
}

function Cards({ hostId, onOpen = openArtifactNote, sessionId = "sess-1" }: { hostId?: string; onOpen?: Parameters<typeof ArtifactNotesCards>[0]["onOpen"]; sessionId?: string }) {
	const entries = useSessionArtifactNotes(sessionId, hostId);
	return <TooltipProvider><ArtifactNotesCards entries={entries} onOpen={onOpen} /></TooltipProvider>;
}

const { requestWorkspaceFileOpen: realRequestWorkspaceFileOpen } = useUiStore.getState();

beforeEach(() => {
	vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
	useUiStore.setState({ requestWorkspaceFileOpen: realRequestWorkspaceFileOpen });
	useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
});

describe("sessionArtifactNotes", () => {
	it("lists one entry per file of the session on its host, by the file's first note, leaving out notes on their way", () => {
		seed();
		expect(sessionArtifactNotes(useArtifactCommentsStore.getState(), "sess-1").map((entry) => entry.key)).toEqual([PLAN, NOTES]);
		expect(sessionArtifactNotes(useArtifactCommentsStore.getState(), "sess-1", "host-2").map((entry) => entry.key)).toEqual([REMOTE]);

		// Notes already in a message are out of view; a file with none left has no entry.
		useArtifactCommentsStore.setState({ sending: ["p1", "n1"] });
		const entries = sessionArtifactNotes(useArtifactCommentsStore.getState(), "sess-1");
		expect(entries.map((entry) => entry.key)).toEqual([NOTES]);
		expect(entries[0]!.notes.map((note) => note.id)).toEqual(["n2"]);
	});
});

describe("ArtifactNotesCards", () => {
	it("draws one card per file, ordered by its first note: its first note's text and the file, or how many notes", () => {
		seed();
		render(<Cards />);
		const cards = screen.getAllByTestId("artifact-notes-card");
		expect(cards).toHaveLength(2);
		// A line names its place; one note shows its file.
		expect(cards[0]).toHaveTextContent("Line 4");
		expect(cards[0]).toHaveTextContent("plan.md");
		// Several notes: the first one's quote, and the count with the file.
		expect(cards[1]).toHaveTextContent("Cache the session list.");
		expect(cards[1]).toHaveTextContent("2 annotations · notes.md");
		expect(screen.getByRole("group", { name: "Comments not sent yet" })).toBeInTheDocument();
	});

	it("draws nothing for a session with no notes waiting", () => {
		seed();
		const { container } = render(<Cards sessionId="sess-3" />);
		expect(container).toBeEmptyDOMElement();
	});

	it("opens a note's file in the session's viewer with its thread shown, from the card's popover", async () => {
		seed();
		const requestWorkspaceFileOpen = vi.fn();
		useUiStore.setState({ requestWorkspaceFileOpen });
		render(<Cards />);
		await userEvent.click(within(screen.getAllByTestId("artifact-notes-card")[0]!).getByRole("button", { name: "1 annotation" }));
		await userEvent.click(await screen.findByRole("button", { name: "Line 4" }));
		expect(requestWorkspaceFileOpen).toHaveBeenCalledExactlyOnceWith("sess-1", "docs/plan.md", undefined, "artifact");
		expect(useArtifactCommentsStore.getState().shown).toEqual({ key: PLAN, id: "tp1" });
	});

	it("asks the file's thread list for a note whose thread is resolved, leaving no card open", () => {
		useUiStore.setState({ requestWorkspaceFileOpen: vi.fn() });
		useArtifactCommentsStore.setState({ pending: {}, sending: [], shown: null, listed: null });
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(PLAN, { sessionId: "sess-1", path: "docs/plan.md", name: "plan.md" }, { place: { kind: "file" }, body: "Tighten it" });
		store.addThreadToChat(PLAN, id);
		store.setThreadResolved(PLAN, id, true);
		const [entry] = sessionArtifactNotes(useArtifactCommentsStore.getState(), "sess-1");
		openArtifactNote(entry!, entry!.notes[0]!.id);
		expect(useArtifactCommentsStore.getState()).toMatchObject({ shown: null, listed: { key: entry!.key, id } });
	});

	it("opens a remote session's note on that host", () => {
		seed();
		const requestWorkspaceFileOpen = vi.fn();
		useUiStore.setState({ requestWorkspaceFileOpen });
		const [entry] = sessionArtifactNotes(useArtifactCommentsStore.getState(), "sess-1", "host-2");
		openArtifactNote(entry!, "r1");
		expect(requestWorkspaceFileOpen).toHaveBeenCalledExactlyOnceWith("sess-1", "notes.md", "host-2", "artifact");
		expect(useArtifactCommentsStore.getState().shown).toEqual({ key: REMOTE, id: "tr1" });
	});

	it("removes one note from the card's popover, and every note of the file with its cross", async () => {
		seed();
		render(<Cards />);
		const notesCard = () => screen.getAllByTestId("artifact-notes-card")[1]!;
		await userEvent.click(within(notesCard()).getByRole("button", { name: "2 annotations" }));
		await userEvent.click(await screen.findByRole("button", { name: "Remove annotation 1" }));
		expect(useArtifactCommentsStore.getState().pending[NOTES]?.comments.map((note) => note.id)).toEqual(["n2"]);
		await waitFor(() => expect(notesCard()).toHaveTextContent("Whole filenotes.md"));

		await userEvent.click(within(notesCard()).getByRole("button", { name: "Remove all annotations" }));
		expect(useArtifactCommentsStore.getState().pending[NOTES]).toBeUndefined();
		expect(screen.getAllByTestId("artifact-notes-card")).toHaveLength(1);
		// The other files' notes stay.
		expect(useArtifactCommentsStore.getState().pending[PLAN]?.comments).toHaveLength(1);
	});
});

describe("takeSessionArtifactComments", () => {
	it("carries every file's notes, by first note, in one message, and marks them on their way", () => {
		seed();
		const carried = takeSessionArtifactComments("sess-1", undefined, "Go ahead");
		expect(carried?.ids).toEqual(["p1", "n1", "n2"]);
		const parsed = parseArtifactCommentMessage(carried!.text);
		expect(parsed?.batches.map((batch) => batch.path)).toEqual(["docs/plan.md", "notes.md"]);
		expect(parsed?.message).toBe("Go ahead");
		expect(useArtifactCommentsStore.getState().sending).toEqual(["p1", "n1", "n2"]);
		// On their way, they leave the chat box.
		expect(sessionArtifactNotes(useArtifactCommentsStore.getState(), "sess-1")).toEqual([]);
	});

	it("carries nothing with a slash command", () => {
		seed();
		expect(takeSessionArtifactComments("sess-1", undefined, "/compact")).toBeNull();
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
	});
});

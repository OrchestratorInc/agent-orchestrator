import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { imageCommentAnchor } from "../../../shared/artifact-comments";
import { useArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { TooltipProvider } from "../ui/tooltip";
import { closeOneNoteLayer } from "./ArtifactNoteBox";
import { LocalArtifactThreadsFooter } from "./LocalArtifactThreadsFooter";

const key = artifactCommentsKey("sess-1", "plan.md");
const owner = { sessionId: "sess-1", path: "plan.md", name: "plan.md" };

function Footer({ canSend, onSent, send }: { canSend?: boolean; onSent?: () => void; send?: (message: string) => Promise<void> }) {
	const queue = useArtifactCommentQueue({ canSend, name: "plan.md", onSent, path: "plan.md", sendMessage: send, sessionId: "sess-1" });
	return <TooltipProvider><LocalArtifactThreadsFooter queue={queue} /></TooltipProvider>;
}

function WideFooter({ path }: { path: string }) {
	const queue = useArtifactCommentQueue({ name: "長".repeat(200), path, sessionId: "sess-1" });
	return <TooltipProvider><LocalArtifactThreadsFooter queue={queue} /></TooltipProvider>;
}

describe("LocalArtifactThreadsFooter", () => {
	afterEach(() => useArtifactCommentsStore.setState({ pending: {}, sending: [], outdated: {}, shown: null }));

	it("sends this file's open threads in chat at once, and keeps them on the file", async () => {
		const store = useArtifactCommentsStore.getState();
		store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.addThread(key, owner, { place: { kind: "file" }, body: "Add a summary" });
		store.addThread(artifactCommentsKey("sess-1", "other.md"), { ...owner, path: "other.md", name: "other.md" }, { place: { kind: "file" }, body: "Elsewhere" });
		const send = vi.fn(async (_message: string) => {});
		const onSent = vi.fn();
		render(<Footer onSent={onSent} send={send} />);

		await userEvent.click(screen.getByRole("button", { name: "Send 2 in chat" }));
		await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Sent"));
		expect(send).toHaveBeenCalledOnce();
		expect(send.mock.calls[0]![0]).toContain("Tighten it");
		expect(send.mock.calls[0]![0]).toContain("Add a summary");
		expect(send.mock.calls[0]![0]).not.toContain("Elsewhere");
		const state = useArtifactCommentsStore.getState();
		expect(state.pending[key]?.comments ?? []).toEqual([]);
		expect(state.pending[key]?.threads).toHaveLength(2);
		expect(onSent).toHaveBeenCalledOnce();
	});

	it("opens the list at a resolved thread a chat note asks for", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Done already" });
		store.setThreadResolved(key, id, true);
		render(<Footer />);
		expect(screen.queryByText("Done already")).not.toBeInTheDocument();
		act(() => useArtifactCommentsStore.getState().setListed({ key, id }));
		expect((await screen.findByText("Done already")).closest("[data-marked-thread]")).not.toBeNull();
		expect(useArtifactCommentsStore.getState().listed).toBeNull();
	});

	it("says a thread whose place leaves no room in a message is too long, and keeps it", async () => {
		const store = useArtifactCommentsStore.getState();
		const path = "長".repeat(500);
		const wide = artifactCommentsKey("sess-1", path);
		store.addThread(wide, { sessionId: "sess-1", path, name: "長".repeat(200) }, { place: { kind: "selection", quote: "長".repeat(600) }, body: "Fix it. ".repeat(50) });
		render(<WideFooter path={path} />);

		await userEvent.click(screen.getByRole("button", { name: "Send 1 in chat" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("These notes are too long to send from here. Send them from the session's chat.");
		expect(useArtifactCommentsStore.getState().pending[wide]?.threads).toHaveLength(1);
	});

	it("does not send again a thread a chat message is carrying now, and says it waits for that message", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.addThreadToChat(key, id);
		const note = useArtifactCommentsStore.getState().pending[key]!.comments[0]!.id;
		store.markSending([note]);
		const send = vi.fn(async (_message: string) => {});
		render(<Footer send={send} />);

		await userEvent.click(screen.getByRole("button", { name: "Send 1 in chat" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("An earlier chat message already carries these comments");
		expect(send).not.toHaveBeenCalled();
		expect(useArtifactCommentsStore.getState().pending[key]!.comments.map((item) => item.id)).toEqual([note]);
	});

	it("says a thread held for an earlier message's retry waits for it, not that it is too long", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.addThreadToChat(key, id);
		const note = useArtifactCommentsStore.getState().pending[key]!.comments[0]!.id;
		window.localStorage.setItem("ao.artifactComments.carried", JSON.stringify({ "msg-1": { carried: { ids: [note], text: "Earlier" }, typed: "", sessionId: "sess-1" } }));
		const send = vi.fn(async (_message: string) => {});
		render(<Footer send={send} />);

		await userEvent.click(screen.getByRole("button", { name: "Send 1 in chat" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("An earlier chat message already carries these comments");
		expect(send).not.toHaveBeenCalled();
		window.localStorage.removeItem("ao.artifactComments.carried");
	});

	it("does not send a thread whose one comment is held for an earlier message's retry, which would send that comment twice", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, id, "And the intro");
		const first = useArtifactCommentsStore.getState().pending[key]!.threads![0]!.comments[0]!.id;
		store.addThreadToChat(key, id, first);
		const note = useArtifactCommentsStore.getState().pending[key]!.comments[0]!.id;
		window.localStorage.setItem("ao.artifactComments.carried", JSON.stringify({ "msg-1": { carried: { ids: [note], text: "Earlier" }, typed: "", sessionId: "sess-1" } }));
		const send = vi.fn(async (_message: string) => {});
		render(<Footer send={send} />);

		await userEvent.click(screen.getByRole("button", { name: "Send 1 in chat" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("An earlier chat message already carries these comments");
		expect(send).not.toHaveBeenCalled();
		expect(useArtifactCommentsStore.getState().pending[key]!.comments.map((item) => item.id)).toEqual([note]);
		window.localStorage.removeItem("ao.artifactComments.carried");
	});

	it("labels a thread with no comment text as a comment on its point, not the whole file", async () => {
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "media", anchor: imageCommentAnchor({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }) }, body: "" });
		render(<Footer send={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "Review" }));
		expect(await screen.findByText("(comment on this point)")).toBeInTheDocument();
		expect(screen.queryByText("Whole file")).not.toBeInTheDocument();
	});

	it("cannot send for a session that takes no messages, an archived or deleted one", () => {
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		render(<Footer canSend={false} send={vi.fn()} />);
		expect(screen.getByRole("button", { name: "Send 1 in chat" })).toBeDisabled();
	});

	it("closes its list on a press outside it and on Esc, but not on a press inside it", async () => {
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		render(<><Footer send={vi.fn()} /><p>Elsewhere</p></>);
		const review = screen.getByRole("button", { name: "Review" });

		await userEvent.click(review);
		await userEvent.click(screen.getByText("Open threads"));
		expect(review).toHaveAttribute("aria-expanded", "true");
		await userEvent.click(screen.getByText("Elsewhere"));
		expect(review).toHaveAttribute("aria-expanded", "false");

		await userEvent.click(review);
		await userEvent.keyboard("{Escape}");
		expect(review).toHaveAttribute("aria-expanded", "false");
	});

	it("closes its list as a note layer, before a dialog around it would take the Escape", async () => {
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		const view = render(<Footer send={vi.fn()} />);
		const review = screen.getByRole("button", { name: "Review" });
		await userEvent.click(review);
		let closed = false;
		act(() => { closed = closeOneNoteLayer(view.container, key); });
		expect(closed).toBe(true);
		expect(review).toHaveAttribute("aria-expanded", "false");
		expect(closeOneNoteLayer(view.container, key)).toBe(false);
	});

	it("gives its place to the card of a thread opened from it, and takes it back", async () => {
		const id = useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		render(<Footer send={vi.fn()} />);
		const review = screen.getByRole("button", { name: "Review" });
		await userEvent.click(review);
		await userEvent.click(screen.getByRole("button", { name: /Tighten it/ }));
		expect(useArtifactCommentsStore.getState().shown).toEqual({ key, id });
		expect(review).toHaveAttribute("aria-expanded", "false");

		review.focus();
		await userEvent.keyboard("{Enter}");
		expect(review).toHaveAttribute("aria-expanded", "true");
		expect(useArtifactCommentsStore.getState().shown).toBeNull();
	});

	it("says why a send failed while its list is open", async () => {
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		render(<Footer send={async () => { throw new Error("Agent is offline"); }} />);
		const review = screen.getByRole("button", { name: "Review" });
		await userEvent.click(review);
		await userEvent.click(screen.getByRole("button", { name: "Send 1 in chat" }));
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("Agent is offline");
		expect(alert).not.toHaveClass("hidden");
		expect(review).toHaveAttribute("aria-expanded", "true");
		await userEvent.click(review);
		expect(screen.getByRole("alert")).toHaveTextContent("Agent is offline");
	});

	it("marks an open thread on text the file no longer has as outdated in its list", async () => {
		const store = useArtifactCommentsStore.getState();
		const gone = store.addThread(key, owner, { place: { kind: "selection", quote: "Ship on Friday." }, body: "Which Friday?" });
		store.addThread(key, owner, { place: { kind: "selection", quote: "Cache it." }, body: "For how long?" });
		store.setOutdated(key, [gone]);
		render(<Footer send={vi.fn()} />);

		await userEvent.click(screen.getByRole("button", { name: "Review" }));
		const outdated = screen.getAllByText("Outdated");
		expect(outdated).toHaveLength(1);
		expect(outdated[0]!.closest("button")).toHaveTextContent("Which Friday?");
	});

	it("keeps the notes in the chat box and says why when the send fails", async () => {
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		render(<Footer send={async () => { throw new Error("Agent is offline"); }} />);

		await userEvent.click(screen.getByRole("button", { name: "Send 1 in chat" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Agent is offline");
		const state = useArtifactCommentsStore.getState();
		expect(state.pending[key]?.comments.map((note) => note.feedback)).toEqual(["Tighten it"]);
		expect(state.sending).toEqual([]);
	});
});

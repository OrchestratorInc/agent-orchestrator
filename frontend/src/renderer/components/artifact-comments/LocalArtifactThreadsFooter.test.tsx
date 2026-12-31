import { act, render as baseRender, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, useState, type ReactElement, type ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { imageCommentAnchor } from "../../../shared/artifact-comments";
import { useArtifactCommentQueue, type ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore, type LocalArtifactThread } from "../../stores/artifact-comments-store";
import { TooltipProvider } from "../ui/tooltip";
import { closeOneNoteLayer } from "./ArtifactNoteBox";
import { carryLocalThreads } from "./carry-local-threads";
import { LocalArtifactThreadsFooter } from "./LocalArtifactThreadsFooter";
import { useCommentPlaceLabel } from "./comment-place-label";

const testQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function QueryWrapper({ children }: { children: ReactNode }) {
	const [client] = useState(testQueryClient);
	return createElement(QueryClientProvider, { client }, children);
}
const render = ((ui: ReactElement, options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: QueryWrapper, ...options })) as typeof baseRender;


const key = artifactCommentsKey("sess-1", "plan.md");
const owner = { sessionId: "sess-1", path: "plan.md", name: "plan.md" };

function Footer({ canSend, linked, onSent, send }: { canSend?: boolean; linked?: LocalArtifactThread; onSent?: () => void; send?: (message: string) => Promise<void> }) {
	const queue = useArtifactCommentQueue({ canSend, name: "plan.md", onSent, path: "plan.md", sendMessage: send, sessionId: "sess-1" });
	return <TooltipProvider><LocalArtifactThreadsFooter queue={linked ? { ...queue, threads: [linked] } : queue} /></TooltipProvider>;
}

function WideFooter({ path }: { path: string }) {
	const queue = useArtifactCommentQueue({ name: "長".repeat(200), path, sessionId: "sess-1" });
	return <TooltipProvider><LocalArtifactThreadsFooter queue={queue} /></TooltipProvider>;
}

describe("LocalArtifactThreadsFooter", () => {
	afterEach(() => useArtifactCommentsStore.setState({ pending: {}, sending: [], outdated: {}, shown: null }));

	const kept = ["k1", "k2"].map((id): LocalArtifactThread => ({ id, place: { kind: "file" }, createdAt: "2026-12-21T00:00:00Z", comments: [{ id: `c-${id}`, body: `Note ${id}`, createdAt: "2026-12-21T00:00:00Z" }] }));
	const onLink: LocalArtifactThread = { ...kept[0]!, id: "t1", comments: [{ id: "c-t1", body: "On the page", createdAt: "2026-12-21T00:00:00Z", author: "Sam" }] };
	const onlyHere = new Set(["k1", "k2"]);

	it("marks the threads only on this computer in a published file's list, resolved ones too", async () => {
		const resolved = { ...kept[1]!, resolvedAt: "2026-12-21T01:00:00Z" };
		const queue = {
			key, owner, comments: [], threads: [onLink, kept[0]!, resolved], canSend: true, checkedLines: new Set(), noFeedback: false, send: vi.fn(), setResolved: vi.fn(),
			published: { thread: () => undefined, actions: {} as never, viewer: { userId: "u-1", isOwner: true }, onlyHere, keptHere: 1, moveHere: vi.fn() },
		} as unknown as ArtifactCommentQueue;
		render(<TooltipProvider><LocalArtifactThreadsFooter queue={queue} /></TooltipProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Review" }));
		expect(screen.getByText("On the page").closest("button")).not.toHaveTextContent("Only on this computer");
		expect(screen.getByText("Note k1").closest("button")).toHaveTextContent("2Whole fileOnly on this computerNote k1");
		await userEvent.click(screen.getByRole("button", { name: /resolved/i }));
		expect(screen.getAllByText("Only on this computer")).toHaveLength(2);
		await userEvent.click(screen.getByRole("button", { name: "Reopen" }));
		expect(queue.setResolved).toHaveBeenCalledExactlyOnceWith("k2", false);
	});

	it("marks the threads on a published file whose link takes no comments as only on this computer", async () => {
		function PdfFooter() {
			const queue = useArtifactCommentQueue({ name: "plan.md", path: "plan.md", publishedWithoutComments: true, sessionId: "sess-1" });
			return <TooltipProvider><LocalArtifactThreadsFooter queue={queue} /></TooltipProvider>;
		}
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		render(<PdfFooter />);
		await userEvent.click(screen.getByRole("button", { name: "Review" }));
		expect(screen.getByText("Tighten it").closest("button")).toHaveTextContent("Only on this computer");
	});

	it("offers to move threads only kept here onto the published page, and says which did not go", async () => {
		const moveHere = vi.fn().mockResolvedValue({ failed: 1, partial: 0 });
		const queue: ArtifactCommentQueue = {
			publishedWithoutComments: false,
			key, owner: { ...owner, hostId: undefined, artifactId: undefined }, comments: [], threads: kept, add: vi.fn(), addAt: vi.fn(), canSend: true, checkedLines: new Set(), noFeedback: false, send: vi.fn(), setResolved: vi.fn(), version: undefined,
			published: { thread: () => undefined, actions: {} as never, viewer: { userId: "u-1", isOwner: true }, onlyHere, keptHere: 2, moveHere },
		};
		render(<TooltipProvider><LocalArtifactThreadsFooter queue={queue} /></TooltipProvider>);

		await userEvent.click(screen.getByRole("button", { name: "Review" }));
		const row = screen.getByTestId("threads-kept-here");
		expect(row).toHaveTextContent("2 open threads are still only on this computerMay quote text that isn't on the page");
		await userEvent.click(screen.getByRole("button", { name: "Move to page" }));
		expect(moveHere).toHaveBeenCalledOnce();
		expect(await screen.findByText("1 thread couldn't go on the published page. It stays on this computer.")).toBeInTheDocument();
	});

	it("shows Move to page as busy while a publish moves the file's threads", async () => {
		useArtifactCommentsStore.setState({ pending: { [key]: { ...owner, comments: [], threads: kept } } });
		const moveHere = vi.fn().mockResolvedValue({ failed: 0, partial: 0 });
		const queue = {
			key, owner, comments: [], threads: kept, canSend: true, checkedLines: new Set(), noFeedback: false, send: vi.fn(), setResolved: vi.fn(),
			published: { thread: () => undefined, actions: {} as never, viewer: { userId: "u-1", isOwner: true }, onlyHere, keptHere: 2, moveHere },
		} as unknown as ArtifactCommentQueue;
		render(<TooltipProvider><LocalArtifactThreadsFooter queue={queue} /></TooltipProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Review" }));
		let stop = (_error: Error) => {};
		const client = { listArtifactShareComments: () => new Promise((_resolve, reject) => { stop = reject; }) } as unknown as Parameters<typeof carryLocalThreads>[0];
		let publish!: Promise<unknown>;
		act(() => { publish = carryLocalThreads(client, "plan-link", key, "(comment)", (thread) => thread.id === "k1").catch(() => undefined); });
		await userEvent.click(screen.getByRole("button", { name: "Move to page" }));
		expect(moveHere).not.toHaveBeenCalled();
		await act(async () => { stop(new Error("offline")); await publish; });
		await userEvent.click(screen.getByRole("button", { name: "Move to page" }));
		expect(moveHere).toHaveBeenCalledOnce();
	});

	it("says both which threads did not move and which moved only in part", async () => {
		const queue = {
			key, owner, comments: [], threads: kept, canSend: true, checkedLines: new Set(), noFeedback: false, send: vi.fn(), setResolved: vi.fn(),
			published: { thread: () => undefined, actions: {} as never, viewer: { userId: "u-1", isOwner: true }, onlyHere, keptHere: 2, moveHere: vi.fn().mockResolvedValue({ failed: 2, partial: 1 }) },
		} as unknown as ArtifactCommentQueue;
		render(<TooltipProvider><LocalArtifactThreadsFooter queue={queue} /></TooltipProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Review" }));
		await userEvent.click(screen.getByRole("button", { name: "Move to page" }));
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("1 thread couldn't go on the published page.");
		expect(alert.textContent!.length).toBeGreaterThan("1 thread couldn't go on the published page. It stays on this computer.".length);
	});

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

	it("clears the toolbar after acceptance and sends only new or changed threads", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Fix the title" });
		store.addThreadToChat(key, id);
		const first = Promise.withResolvers<void>();
		const send = vi.fn<(message: string) => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
		const view = render(<Footer send={send} />);
		const sendOne = () => screen.getByRole("button", { name: "Send 1 in chat" });
		await userEvent.click(sendOne());
		expect(sendOne()).toBeDisabled();
		await act(async () => first.resolve());
		expect(screen.getByRole("status")).toHaveTextContent("Sent");
		expect(useArtifactCommentsStore.getState().pending[key]?.comments).toEqual([]);
		view.unmount();
		render(<Footer send={send} />);
		expect(screen.queryByRole("button", { name: /Send .* in chat/ })).toBeNull();
		expect(screen.getByRole("button", { name: "Review" })).toHaveTextContent("1 thread");
		act(() => { store.addThread(key, owner, { place: { kind: "file" }, body: "Check the date" }); });
		await userEvent.click(sendOne());
		expect(send.mock.calls[1]![0]).toContain("Check the date");
		expect(send.mock.calls[1]![0]).not.toContain("Fix the title");
		act(() => { store.replyThread(key, id, "Use sentence case"); });
		await userEvent.click(sendOne());
		expect(send.mock.calls[2]![0]).toContain("Use sentence case");
		expect(send.mock.calls[2]![0]).not.toContain("Check the date");
	});

	it.each([false, true])("tracks toolbar delivery through a move with an intervening reply=%s", async (reply) => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Title" });
		const delivery = Promise.withResolvers<void>();
		const send = vi.fn((_message: string) => delivery.promise);
		const view = render(<Footer send={send} />);
		await userEvent.click(screen.getByRole("button", { name: "Send 1 in chat" }));
		const moved: LocalArtifactThread = {
			id: `link-${id}`, place: { kind: "file" }, createdAt: "",
			comments: [{ id: "c1", body: "Title", author: "Me", createdAt: "" }],
		};
		if (reply) moved.comments.push({ id: "c2", body: "Also update the date", author: "Sam", createdAt: "" });
		act(() => {
			store.moveThreadToLink(key, id, moved);
			store.syncSharedNotes(key, [moved], true);
		});
		await act(async () => delivery.resolve());
		expect(send).toHaveBeenCalledOnce();
		expect(useArtifactCommentsStore.getState().pending[key]?.comments ?? []).toEqual([]);
		view.unmount();
		render(<Footer send={send} linked={moved} />);
		const action = screen.queryByRole("button", { name: "Send 1 in chat" });
		if (reply) expect(action).toBeEnabled();
		else expect(action).toBeNull();
	});

	it("leaves a reply added during delivery available for the next toolbar send", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Title" });
		const first = Promise.withResolvers<void>();
		const send = vi.fn<(message: string) => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
		render(<Footer send={send} />);
		const sendOne = () => screen.getByRole("button", { name: "Send 1 in chat" });
		await userEvent.click(sendOne());
		act(() => { store.replyThread(key, id, "New reply"); });
		await act(async () => first.resolve());
		expect(sendOne()).toBeEnabled();
		await userEvent.click(sendOne());
		expect(send.mock.calls[0]![0]).not.toContain("New reply");
		expect(send.mock.calls[1]![0]).toContain("New reply");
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

	it("truncates long selection quotes before a split surrogate pair while keeping the stored quote intact", () => {
		const { result } = renderHook(() => useCommentPlaceLabel());
		const splitQuote = `${"a".repeat(59)}😀 more`;
		const exactQuote = `${"b".repeat(60)}😀 more`;
		const splitLabel = result.current({ kind: "selection", quote: splitQuote });
		const exactLabel = result.current({ kind: "selection", quote: exactQuote });
		expect(splitLabel).toBe(`“${"a".repeat(59)}…”`);
		expect(exactLabel).toBe(`“${"b".repeat(60)}…”`);
		expect(splitLabel).not.toMatch(/[\uD800-\uDFFF]/);
		expect(splitQuote).toBe(`${"a".repeat(59)}😀 more`);
	});
});

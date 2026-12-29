import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMemo, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore, type PendingArtifactComment } from "../../stores/artifact-comments-store";
import { TooltipProvider } from "../ui/tooltip";
import { fileAnnotationKey, type ActiveFileAnnotationTarget, type FileAnnotationModel } from "../WorkspaceDiffView";
import { frameScale, LocalArtifactPageComments } from "./LocalArtifactPageComments";

const key = artifactCommentsKey("sess-page", "page.html");

function queueWith(comments: PendingArtifactComment[]): ArtifactCommentQueue {
	return { key, owner: { sessionId: "sess-page", path: "page.html", name: "page.html" }, comments, threads: [] } as unknown as ArtifactCommentQueue;
}

function annotationModel(): FileAnnotationModel & { begin: ReturnType<typeof vi.fn> } {
	return {
		targets: [],
		begin: vi.fn(),
		cancel: vi.fn(),
		draftFor: () => "",
		setDraft: vi.fn(),
		statusFor: () => "idle",
		submit: vi.fn(),
	} as unknown as FileAnnotationModel & { begin: ReturnType<typeof vi.fn> };
}

function Harness({ annotation, queue }: { annotation: FileAnnotationModel; queue: ArtifactCommentQueue }) {
	const ref = useRef<HTMLDivElement>(null);
	return (
		<TooltipProvider>
			<div ref={ref}><iframe title="page" /></div>
			<LocalArtifactPageComments annotation={annotation} path="page.html" queue={queue} wrapperRef={ref} />
		</TooltipProvider>
	);
}

function fromPage(method: string, params: object) {
	const frame = document.querySelector("iframe")!;
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data: { jsonrpc: "2.0", method, params }, source: frame.contentWindow }));
	});
}

describe("LocalArtifactPageComments", () => {
	afterEach(() => {
		cleanup();
		useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
	});

	it("opens a comment on a text selection outside comment mode, keeps element picks for comment mode, and ignores view-only pages", () => {
		const annotation = annotationModel();
		render(<Harness annotation={annotation} queue={queueWith([])} />);
		fromPage("ao/commentPick", { text: "", name: "Chart", tag: "img", rect: { x: 10, y: 20, w: 200, h: 120 } });
		expect(annotation.begin).not.toHaveBeenCalled();
		fromPage("ao/commentPick", { text: "What happened", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } });
		expect(annotation.begin).toHaveBeenCalledWith({ path: "page.html", side: "file", surface: "focused", quote: "What happened" });

		cleanup();
		const roAnnotation = annotationModel();
		render(<Harness annotation={roAnnotation} queue={{ ...queueWith([]), noFeedback: true } as unknown as ArtifactCommentQueue} />);
		const post = vi.spyOn(document.querySelector("iframe")!.contentWindow!, "postMessage");
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ params: { comments: expect.objectContaining({ select: false }) } }), "*");
		act(() => useArtifactCommentsStore.getState().setPicking(null));
		fromPage("ao/commentPick", { text: "What happened", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } });
		expect(roAnnotation.begin).not.toHaveBeenCalled();
	});

	it("closes an empty composer when clicking outside or in the page, and keeps a written one open", () => {
		const open = { path: "page.html", side: "file" as const, surface: "focused" as const, quote: "What happened" };
		let draft = "";
		const cancel = vi.fn();
		const annotation = { ...annotationModel(), targets: [open], draftFor: () => draft, cancel } as unknown as FileAnnotationModel;
		render(<Harness annotation={annotation} queue={queueWith([])} />);
		fromPage("ao/commentPick", { text: "What happened", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } });
		fromPage("ao/commentDismiss", {});
		expect(cancel).toHaveBeenCalledTimes(1);

		draft = "Keep me";
		fromPage("ao/commentDismiss", {});
		expect(cancel).toHaveBeenCalledTimes(1);
		act(() => {
			document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		});
		expect(cancel).toHaveBeenCalledTimes(1);

		draft = "";
		act(() => {
			document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		});
		expect(cancel).toHaveBeenCalledTimes(2);
	});

	it("opens a comment on a picked element with no text by its name, not a quote the page cannot find again", () => {
		const annotation = annotationModel();
		render(<Harness annotation={annotation} queue={queueWith([])} />);
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		fromPage("ao/commentPick", { text: "", name: "Revenue chart", tag: "img", rect: { x: 10, y: 20, w: 200, h: 120 } });
		expect(annotation.begin).toHaveBeenCalledWith({ path: "page.html", side: "file", surface: "focused", element: 'the picked image "Revenue chart"' });
		fromPage("ao/commentPick", { text: "", name: "", tag: "canvas", rect: { x: 10, y: 200, w: 200, h: 120 } });
		expect(annotation.begin).toHaveBeenLastCalledWith({ path: "page.html", side: "file", surface: "focused", element: "the picked canvas" });
	});

	it("tells the page its marks and opens a pinned comment's popover where the page says it is", async () => {
		const comment: PendingArtifactComment = { id: "c1", createdAt: "2026-11-29T00:00:00Z", place: { kind: "selection", quote: "What happened" }, feedback: "Rename to Impact." };
		const thread = { id: "c1", place: comment.place, createdAt: comment.createdAt, comments: [{ id: "first", body: "Rename to Impact.", createdAt: comment.createdAt }] };
		render(<Harness annotation={annotationModel()} queue={{ ...queueWith([comment]), threads: [thread] } as unknown as ArtifactCommentQueue} />);
		const frame = document.querySelector("iframe")!;
		const post = vi.spyOn(frame.contentWindow!, "postMessage");
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		await waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({
			params: { comments: expect.objectContaining({ on: true, picking: true, marks: [{ id: "c1", n: 1, quote: "What happened" }] }) },
		}), "*"));

		fromPage("ao/commentMark", { id: "c1" });
		expect(useArtifactCommentsStore.getState().shown).toEqual({ key, id: "c1" });
		fromPage("ao/commentRect", { id: "c1", rect: { x: 10, y: 20, w: 200, h: 24 } });
		// The note's thread, to reply to, resolve or add to chat.
		const card = await screen.findByTestId("local-thread-card");
		expect(within(card).getByText("Rename to Impact.")).toBeInTheDocument();

		// Esc in the page closes the popover, then leaves comment mode.
		fromPage("ao/commentEscape", {});
		expect(useArtifactCommentsStore.getState().shown).toBeNull();
		fromPage("ao/commentEscape", {});
		expect(useArtifactCommentsStore.getState().pickingFor).toBeNull();
	});

	it("has the page find a published comment's element by its path and description", () => {
		const place = { kind: "described" as const, where: "the picked canvas", path: "body>canvas:1" };
		const comments = ["link", "here"].map((id) => ({ id, createdAt: "2026-12-22T00:00:00Z", place, feedback: "Label the axis." }));
		const queue = { ...queueWith(comments), published: { thread: (id: string) => (id === "link" ? {} : undefined) } };
		render(<Harness annotation={annotationModel()} queue={queue as unknown as ArtifactCommentQueue} />);
		const post = vi.spyOn(document.querySelector("iframe")!.contentWindow!, "postMessage");
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ params: { comments: expect.objectContaining({ marks: [{ id: "link", n: 1, path: place.path, where: place.where }, { id: "here", n: 2, path: place.path }] }) } }), "*");
		cleanup();
		// The page has changed: by its signature alone, never by its path.
		const found = { ...queue, comments: [{ ...comments[0]!, place: { ...place, signature: "canvas#orders" } }] };
		render(<Harness annotation={annotationModel()} queue={found as unknown as ArtifactCommentQueue} />);
		const posted = vi.spyOn(document.querySelector("iframe")!.contentWindow!, "postMessage");
		act(() => useArtifactCommentsStore.getState().setPicking(null));
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		expect(posted).toHaveBeenLastCalledWith(expect.objectContaining({ params: { comments: expect.objectContaining({ marks: [{ id: "link", n: 1, path: place.path, signature: "canvas#orders" }] }) } }), "*");
	});

	it("saves where a picked element with no text is, and has the page pin it there", async () => {
		const annotation = annotationModel();
		const place = { kind: "described" as const, where: "the picked canvas", path: "body>main:1>canvas:1", signature: "canvas#orders" };
		const comment: PendingArtifactComment = { id: "c1", createdAt: "2026-11-29T00:00:00Z", place, feedback: "Label the axis." };
		const thread = { id: "c1", place, createdAt: comment.createdAt, comments: [{ id: "first", body: comment.feedback, createdAt: comment.createdAt }] };
		render(<Harness annotation={annotation} queue={{ ...queueWith([comment]), threads: [thread] } as unknown as ArtifactCommentQueue} />);
		const post = vi.spyOn(document.querySelector("iframe")!.contentWindow!, "postMessage");
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ params: { comments: expect.objectContaining({ marks: [{ id: "c1", n: 1, path: place.path, signature: place.signature }] }) } }), "*");
		const pick = { text: "", name: "", tag: "canvas", rect: { x: 10, y: 20, w: 200, h: 120 } };
		fromPage("ao/commentPick", { ...pick, path: place.path, signature: place.signature });
		expect(annotation.begin).toHaveBeenLastCalledWith({ path: "page.html", side: "file", surface: "focused", element: place.where, elementPath: place.path, elementSignature: place.signature });
		fromPage("ao/commentPick", { ...pick, path: "body>main:1>canvas" });
		expect(annotation.begin).toHaveBeenLastCalledWith({ path: "page.html", side: "file", surface: "focused", element: place.where });

		vi.useFakeTimers();
		try {
			act(() => useArtifactCommentsStore.getState().setShown({ key, id: "c1" }));
			fromPage("ao/commentRect", { id: "c1", rect: null });
			act(() => vi.advanceTimersByTime(2000));
			expect(within(screen.getByTestId("local-thread-card")).getByText("Label the axis.")).toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it("moves an open box, with what was typed, to another element picked at its place, and keeps it for the same one", () => {
		const open = { path: "page.html", side: "file" as const, surface: "focused" as const, element: "the picked canvas", elementPath: "body>main:1>canvas:1", elementSignature: "canvas#orders" };
		const annotation = { ...annotationModel(), targets: [open], draftFor: () => "Label the axis." } as unknown as FileAnnotationModel & { begin: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn>; setDraft: ReturnType<typeof vi.fn> };
		render(<Harness annotation={annotation} queue={queueWith([])} />);
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		const pick = { text: "", name: "", tag: "canvas", rect: { x: 10, y: 20, w: 200, h: 120 }, path: open.elementPath };
		fromPage("ao/commentPick", { ...pick, signature: open.elementSignature });
		expect(annotation.begin).not.toHaveBeenCalled();
		expect(annotation.cancel).not.toHaveBeenCalled();
		fromPage("ao/commentPick", { ...pick, signature: "canvas#costs" });
		const next = { ...open, elementSignature: "canvas#costs" };
		expect(annotation.cancel).toHaveBeenCalledWith(open);
		expect(annotation.begin).toHaveBeenCalledWith(next);
		expect(annotation.setDraft).toHaveBeenCalledWith(next, "Label the axis.");
	});

	it("shows a loader while the page finds an opened thread, then opens it at the bottom, and beside its element once found", async () => {
		const place = { kind: "described" as const, where: "the picked canvas", path: "body>canvas:1" };
		const comment: PendingArtifactComment = { id: "c1", createdAt: "2026-11-29T00:00:00Z", place, feedback: "Label the axis." };
		const thread = { id: "c1", place, createdAt: comment.createdAt, comments: [{ id: "first", body: comment.feedback, createdAt: comment.createdAt }] };
		render(<Harness annotation={annotationModel()} queue={{ ...queueWith([comment]), threads: [thread] } as unknown as ArtifactCommentQueue} />);
		vi.useFakeTimers();
		try {
			act(() => useArtifactCommentsStore.getState().setShown({ key, id: "c1" }));
			// A page still drawing may not have it yet: no jump to the bottom and back.
			fromPage("ao/commentRect", { id: "c1", rect: null });
			expect(screen.queryByRole("status")).toBeNull();
			act(() => vi.advanceTimersByTime(200));
			expect(screen.getByRole("status")).toHaveTextContent("Loading…");
			expect(screen.queryByText("Label the axis.")).toBeNull();
			act(() => vi.advanceTimersByTime(1800));
			expect(screen.queryByRole("status")).toBeNull();
			expect(screen.getByText("Label the axis.")).toBeInTheDocument();
			fromPage("ao/commentRect", { id: "c1", rect: { x: 10, y: 20, w: 200, h: 24 } });
			expect(screen.getAllByText("Label the axis.")).toHaveLength(1);
			expect(screen.getByTestId("local-thread-card").parentElement).toHaveClass("fixed");
		} finally {
			vi.useRealTimers();
		}
	});

	it("hides an open thread's card while its text is scrolled out of the page, keeping a typed reply", async () => {
		const comment: PendingArtifactComment = { id: "away", createdAt: "2026-11-29T00:00:00Z", place: { kind: "selection", quote: "What happened" }, feedback: "Rename to Impact." };
		const thread = { id: "away", place: comment.place, createdAt: comment.createdAt, comments: [{ id: "first", body: "Rename to Impact.", createdAt: comment.createdAt }] };
		useArtifactCommentsStore.setState({ pending: { [key]: { sessionId: "sess-page", path: "page.html", name: "page.html", comments: [], threads: [thread] } } });
		render(<Harness annotation={annotationModel()} queue={{ ...queueWith([comment]), threads: [thread] } as unknown as ArtifactCommentQueue} />);
		document.querySelector("iframe")!.getBoundingClientRect = () => new DOMRect(0, 100, 600, 400);
		fromPage("ao/commentMark", { id: "away" });
		const at = (y: number, scrolledAway = false) => fromPage("ao/commentRect", { id: "away", rect: { x: 10, y, w: 200, h: 24 }, scrolledAway });
		at(200);
		const card = await screen.findByTestId("local-thread-card");
		const before = card.parentElement!.style.top;
		await userEvent.type(within(card).getByRole("textbox"), "Or Outcome");
		at(120);
		expect(card.parentElement!.style.top).not.toBe(before);
		expect(card).toBeVisible();
		for (const y of [-24, 400]) {
			at(y);
			expect(card).not.toBeVisible();
			at(-10);
			expect(card).toBeVisible();
		}
		// Out of sight in a scroller inside the page.
		at(120, true);
		expect(card).not.toBeVisible();
		at(120);
		expect(card).toBeVisible();
		expect(within(card).getByRole("textbox")).toHaveValue("Or Outcome");
	});

	it("closes one layer per press when the page reports the press before main does", () => {
		render(<Harness annotation={annotationModel()} queue={queueWith([])} />);
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		act(() => useArtifactCommentsStore.getState().setShown({ key, id: "c1" }));
		fromPage("ao/commentEscape", {});
		expect(useArtifactCommentsStore.getState().shown).toBeNull();
		// Main's report of the same press, dispatched on the frame, closes nothing more.
		const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		act(() => void document.querySelector("iframe")!.dispatchEvent(escape));
		expect(escape.defaultPrevented).toBe(true);
		expect(useArtifactCommentsStore.getState().pickingFor).toBe(key);
	});

	it("lets a closing menu's Escape through to the notes, and an open menu keep it", () => {
		render(<Harness annotation={annotationModel()} queue={queueWith([])} />);
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		const menu = document.body.appendChild(document.createElement("div"));
		menu.setAttribute("role", "menu");
		menu.dataset.state = "closed";
		vi.spyOn(menu, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
		const press = () => {
			const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
			act(() => void document.querySelector("iframe")!.dispatchEvent(escape));
			return escape;
		};
		try {
			menu.dataset.state = "open";
			expect(press().defaultPrevented).toBe(false);
			expect(useArtifactCommentsStore.getState().pickingFor).toBe(key);
			menu.dataset.state = "closed";
			expect(press().defaultPrevented).toBe(true);
			expect(useArtifactCommentsStore.getState().pickingFor).toBeNull();
		} finally {
			menu.remove();
		}
	});

	it("opens a pinned thread where its element is: reply to it, and add a comment to chat from its menu", async () => {
		const comment: PendingArtifactComment = { id: "c1", createdAt: "2026-11-29T00:00:00Z", place: { kind: "selection", quote: "What happened" }, feedback: "Rename to Impact." };
		const thread = { id: "c1", place: comment.place, createdAt: comment.createdAt, comments: [{ id: "first", body: "Rename to Impact.", createdAt: comment.createdAt }] };
		useArtifactCommentsStore.setState({ pending: { [key]: { sessionId: "sess-page", path: "page.html", name: "page.html", comments: [], threads: [thread] } } });
		const queue = { ...queueWith([comment]), canSend: true, threads: [thread] } as unknown as ArtifactCommentQueue;
		render(<Harness annotation={annotationModel()} queue={queue} />);
		fromPage("ao/commentMark", { id: "c1" });
		fromPage("ao/commentRect", { id: "c1", rect: { x: 10, y: 20, w: 200, h: 24 } });
		const card = await screen.findByTestId("local-thread-card");
		expect(within(card).getByText("Rename to Impact.")).toBeInTheDocument();
		await userEvent.type(within(card).getByRole("textbox", { name: "Reply…" }), "Or Outcome.{Enter}");
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.[0]?.comments.map((item) => item.body)).toEqual(["Rename to Impact.", "Or Outcome."]);

		await userEvent.click(within(card).getAllByRole("button", { name: "Comment actions" })[0]!);
		await userEvent.click(await screen.findByRole("menuitem", { name: "Add to chat" }));
		expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((note) => [note.commentId, note.feedback])).toEqual([["first", "Rename to Impact."]]);
	});

	it("opens a thread whose text the page no longer has at the bottom of the view", async () => {
		const comment: PendingArtifactComment = { id: "c1", createdAt: "2026-11-29T00:00:00Z", place: { kind: "selection", quote: "What happened" }, feedback: "Rename to Impact." };
		const thread = { id: "c1", place: comment.place, createdAt: comment.createdAt, comments: [{ id: "first", body: "Rename to Impact.", createdAt: comment.createdAt }] };
		useArtifactCommentsStore.setState({ pending: { [key]: { sessionId: "sess-page", path: "page.html", name: "page.html", comments: [], threads: [thread] } } });
		render(<Harness annotation={annotationModel()} queue={{ ...queueWith([comment]), threads: [thread] } as unknown as ArtifactCommentQueue} />);
		vi.useFakeTimers();
		try {
			act(() => useArtifactCommentsStore.getState().setShown({ key, id: "c1" }));
			fromPage("ao/commentRect", { id: "c1", rect: null });
			expect(screen.queryByTestId("local-thread-card")).not.toBeInTheDocument();
			act(() => vi.advanceTimersByTime(2000));
			expect(within(screen.getByTestId("local-thread-card")).getByText("Rename to Impact.")).toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps each open comment's box where its element is, and a picked element's written box when it is picked again", async () => {
		const begin = vi.fn();
		const drafts: Record<string, string> = {};
		function Stateful() {
			const ref = useRef<HTMLDivElement>(null);
			const [targets, setTargets] = useState<ActiveFileAnnotationTarget[]>([]);
			const annotation = useMemo(() => ({
				targets,
				begin: (target: ActiveFileAnnotationTarget) => {
					begin(target);
					setTargets((current) => [...current, target]);
				},
				cancel: (target?: ActiveFileAnnotationTarget) => setTargets((current) => (target ? current.filter((open) => fileAnnotationKey(open) !== fileAnnotationKey(target)) : [])),
				draftFor: (target: ActiveFileAnnotationTarget) => drafts[fileAnnotationKey(target)] ?? "",
				setDraft: (target: ActiveFileAnnotationTarget, draft: string) => { drafts[fileAnnotationKey(target)] = draft; },
				statusFor: () => "idle",
				submit: vi.fn(),
				add: vi.fn(),
			}) as unknown as FileAnnotationModel, [targets]);
			return (
				<TooltipProvider>
					<div ref={ref}><iframe title="page" /></div>
					<LocalArtifactPageComments annotation={annotation} path="page.html" queue={queueWith([])} wrapperRef={ref} />
				</TooltipProvider>
			);
		}
		render(<Stateful />);
		const post = vi.spyOn(document.querySelector("iframe")!.contentWindow!, "postMessage");
		const pending = () => (post.mock.calls.at(-1)?.[0] as { params: { comments: { pending?: string | null } } }).params.comments.pending;
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		expect(pending()).toBeNull();
		const heading = { path: "page.html", side: "file" as const, surface: "focused" as const, quote: "What happened" };
		fromPage("ao/commentPick", { text: "What happened", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } });
		expect(begin).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(pending()).toBe("What happened"));
		drafts[fileAnnotationKey(heading)] = "Rename it";
		// The same element again: its written box stays open, not toggled shut.
		fromPage("ao/commentPick", { text: "What happened", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } });
		expect(begin).toHaveBeenCalledTimes(1);

		// Another element: its box opens; closing it brings back the first box, still where its element is.
		fromPage("ao/commentPick", { text: "Root cause", tag: "h2", rect: { x: 10, y: 300, w: 200, h: 24 } });
		expect(begin).toHaveBeenCalledTimes(2);
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.getAllByRole("textbox")).toHaveLength(1));

		// As the page scrolls, the box follows its element.
		fromPage("ao/commentPick", { text: "Next steps", tag: "h2", rect: { x: 10, y: 400, w: 200, h: 24 } });
		// The box's placed wrapper, not the note box inside it.
		const box = () => screen.getAllByRole("textbox").at(-1)!.closest<HTMLElement>("[data-artifact-comment-ui][style]")!;
		const before = box().style.top;
		fromPage("ao/commentPickRect", { rect: { x: 10, y: 100, w: 200, h: 24 } });
		await waitFor(() => expect(box().style.top).not.toBe(before));

		// Picking an earlier written box's text again brings that box back, so the page tints what the box is on; both drafts stay.
		drafts[fileAnnotationKey({ ...heading, quote: "Next steps" })] = "Add owners";
		fromPage("ao/commentPick", { text: "Open questions", tag: "h2", rect: { x: 10, y: 500, w: 200, h: 24 } });
		await waitFor(() => expect(pending()).toBe("Open questions"));
		await userEvent.type(screen.getAllByRole("textbox").at(-1)!, "Who decides?");
		const calls = begin.mock.calls.length;
		fromPage("ao/commentPick", { text: "Next steps", tag: "h2", rect: { x: 10, y: 400, w: 200, h: 24 } });
		expect(begin).toHaveBeenCalledTimes(calls);
		await waitFor(() => expect(pending()).toBe("Next steps"));
		expect(drafts[fileAnnotationKey({ ...heading, quote: "Open questions" })]).toBe("Who decides?");
		// The box brought back takes the caret.
		await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox")));

		// An image's box shown again after another image's box closes stays put: the page still follows the other image.
		await userEvent.keyboard("{Escape}");
		fromPage("ao/commentPick", { text: "", name: "Chart A", tag: "img", rect: { x: 10, y: 600, w: 200, h: 100 } });
		await waitFor(() => expect(screen.getAllByRole("textbox")).toHaveLength(1));
		await userEvent.type(screen.getByRole("textbox"), "Axis");
		act(() => screen.getByRole("textbox").blur());
		fromPage("ao/commentPick", { text: "", name: "Chart B", tag: "img", rect: { x: 10, y: 900, w: 200, h: 100 } });
		await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox")));
		expect(screen.getByRole("textbox")).toHaveValue("");
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("Axis"));
		const shown = box().style.top;
		fromPage("ao/commentPickRect", { rect: { x: 10, y: 50, w: 200, h: 100 } });
		expect(box().style.top).toBe(shown);
	});
});

describe("frameScale", () => {
	const frameOf = (offsetWidth: number) => {
		const frame = document.createElement("iframe");
		Object.defineProperty(frame, "offsetWidth", { configurable: true, value: offsetWidth });
		return frame;
	};

	it("is the frame's drawn width over its layout width, as a Cloud page's zoomed frame is drawn", () => {
		expect(frameScale(frameOf(500), new DOMRect(0, 0, 750, 400))).toBe(1.5);
		expect(frameScale(frameOf(800), new DOMRect(0, 0, 400, 300))).toBe(0.5);
	});

	it("is 1 for an unscaled or unlaid-out frame", () => {
		expect(frameScale(frameOf(600), new DOMRect(0, 0, 600, 400))).toBe(1);
		expect(frameScale(frameOf(0), new DOMRect(0, 0, 600, 400))).toBe(1);
		expect(frameScale(frameOf(600), new DOMRect(0, 0, 0, 0))).toBe(1);
	});
});

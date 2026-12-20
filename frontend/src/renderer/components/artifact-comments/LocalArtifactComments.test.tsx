import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, useEffect, useRef, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { registerPdfDocumentText } from "../../lib/pdf-document-text";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { TableFileView } from "../TableFileView";
import { TooltipProvider } from "../ui/tooltip";
import { LocalArtifactCommentMarks, revealRange, stackPins, useDismissShown } from "./LocalArtifactComments";

const KEY = artifactCommentsKey("sess-pdf", "report.pdf");

/** A view whose pages scroll inside it, as a PDF's do. */
function PdfLikeView({ canSend, children }: { canSend?: boolean; children?: ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	const queue = useArtifactCommentQueue({ canSend, name: "report.pdf", path: "report.pdf", sessionId: "sess-pdf" });
	return (
		<TooltipProvider>
			<div data-artifact-scroll="" data-testid="view" ref={ref}>
				<div data-artifact-scroll="" data-testid="pages"><p>Ship on Friday.</p></div>
				{children}
			</div>
			{/* Beside the view, as the file view has it: the view's ref is set by the time the marks place. */}
			<LocalArtifactCommentMarks containerRef={ref} queue={queue} />
		</TooltipProvider>
	);
}

/** A file's view showing `shown`; with `pdfText`, a PDF whose pages not drawn hold the rest of that text. */
function TextView({ code = false, pdfText, shown }: { code?: boolean; pdfText?: string; shown: string }) {
	const ref = useRef<HTMLDivElement>(null);
	const pagesRef = useRef<HTMLDivElement>(null);
	const queue = useArtifactCommentQueue({ name: "report.pdf", path: "report.pdf", sessionId: "sess-pdf" });
	useEffect(() => (pdfText === undefined || !pagesRef.current ? undefined : registerPdfDocumentText(pagesRef.current, async () => pdfText)), [pdfText]);
	return (
		<TooltipProvider>
			<div ref={ref}>
				<div {...(pdfText === undefined ? {} : { "data-pdf-document": "" })} ref={pagesRef}>{code ? createElement("diffs-container") : <p>{shown}</p>}</div>
			</div>
			<LocalArtifactCommentMarks containerRef={ref} queue={queue} />
		</TooltipProvider>
	);
}

function SortedTable() {
	const ref = useRef<HTMLDivElement>(null);
	const queue = useArtifactCommentQueue({ name: "report.pdf", path: "report.pdf", sessionId: "sess-pdf" });
	return (
		<TooltipProvider>
			<div ref={ref}><TableFileView content={"name,count\nb,2\na,1\n"} path="report.csv" /></div>
			<LocalArtifactCommentMarks containerRef={ref} queue={queue} />
		</TooltipProvider>
	);
}

const outdatedIds = () => useArtifactCommentsStore.getState().outdated[KEY] ?? [];

describe("LocalArtifactCommentMarks", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null, outdated: {} });
	});

	it("marks a thread outdated once the view has settled without its text, not while it is still drawing", async () => {
		const owner = { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" };
		const late = useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "selection", quote: "Cache it." }, body: "For how long?" })!;
		const gone = useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "selection", quote: "Ship on Friday." }, body: "Which Friday?" })!;
		const view = render(<TextView shown="Loading" />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
		expect(outdatedIds()).toEqual([]);
		view.rerender(<TextView shown="Cache it." />);
		await waitFor(() => expect(outdatedIds()).toEqual([gone]), { timeout: 2000 });
		expect(outdatedIds()).not.toContain(late);
	});

	it("does not mark threads outdated in code view, which draws its text where the search does not look", async () => {
		const owner = { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" };
		useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "selection", quote: "Cache it." }, body: "For how long?" });
		render(<TextView code shown="" />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
		expect(outdatedIds()).toEqual([]);
	});

	it("does not mark a thread outdated because its table is sorted", async () => {
		useArtifactCommentsStore.getState().addThread(KEY, { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" }, { place: { kind: "selection", quote: "b2 a1" }, body: "Check both" });
		render(<SortedTable />);
		await userEvent.click(screen.getByRole("button", { name: "name" }));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
		expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["a", "1", "b", "2"]);
		expect(outdatedIds()).toEqual([]);
	});

	it("opens the delete dialog over the thread's card", async () => {
		const id = useArtifactCommentsStore.getState().addThread(KEY, { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" }, { place: { kind: "selection", quote: "Ship on Friday." }, body: "Which Friday?" });
		render(<PdfLikeView />);
		act(() => useArtifactCommentsStore.getState().setShown({ key: KEY, id }));
		const card = await screen.findByTestId("local-thread-card");
		// The same layer as dialogs, which come later in the page.
		expect((card.closest(".fixed") as HTMLElement).style.zIndex).toBe("var(--z-overlay)");
	});

	it("tells a PDF thread on a page not drawn from one on text the PDF no longer has", async () => {
		const owner = { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" };
		const farPage = useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "selection", quote: "Page twelve says this." }, body: "Check it" })!;
		const gone = useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "selection", quote: "Removed line." }, body: "Why?" })!;
		render(<TextView pdfText={"Page one.\nPage twelve\nsays this."} shown="Page one." />);
		await waitFor(() => expect(outdatedIds()).toEqual([gone]), { timeout: 2000 });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
		expect(outdatedIds()).toEqual([gone]);
		expect(outdatedIds()).not.toContain(farPage);
	});

	it("reads a rewritten PDF again, dropping the old one's text and a read of it still running", async () => {
		const owner = { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" };
		const id = useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "selection", quote: "Page twelve says this." }, body: "Check it" })!;
		const view = render(<TextView pdfText="Page twelve says this." shown="Page one." />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
		expect(outdatedIds()).toEqual([]);
		view.rerender(<TextView pdfText="Page twelve is new." shown="Page one." />);
		await waitFor(() => expect(outdatedIds()).toEqual([id]));
		const pages = view.container.querySelector("[data-pdf-document]")!;
		let finishOld = (_text: string) => {};
		act(() => void registerPdfDocumentText(pages, () => new Promise((resolve) => { finishOld = resolve; })));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
		act(() => void registerPdfDocumentText(pages, async () => "Page twelve says this."));
		await waitFor(() => expect(outdatedIds()).toEqual([]));
		await act(async () => { finishOld("Nothing"); await new Promise((resolve) => setTimeout(resolve, 100)); });
		expect(outdatedIds()).toEqual([]);
	});

	it("stacks pins on one line, so each can be seen and opened", async () => {
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(40, 200, 120, 16));
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			return this.dataset.testid ? new DOMRect(0, 0, 400, 400) : new DOMRect(0, 0, 0, 0);
		});
		const owner = { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" };
		for (const quote of ["Ship on", "Friday."]) useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "selection", quote }, body: quote });
		render(<PdfLikeView />);
		await screen.findByRole("button", { name: /2/ });
		expect([...document.querySelectorAll<HTMLElement>("[data-artifact-note-pin]")].map((pin) => [pin.textContent, pin.style.top])).toEqual([["1", "200px"], ["2", "226px"]]);
	});

	it("moves down only the pins that would cover the one above", () => {
		const pins = [{ number: 3, top: 300 }, { number: 2, top: 100 }, { number: 1, top: 100 }, { number: 4, top: 130 }];
		expect(stackPins(pins).map(({ number, top }) => [number, top])).toEqual([[1, 100], [2, 126], [4, 152], [3, 300]]);
	});

	it("offers no Add to chat on a thread whose session takes no messages", async () => {
		const id = useArtifactCommentsStore.getState().addThread(KEY, { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" }, { place: { kind: "selection", quote: "Ship on Friday." }, body: "Which Friday?" })!;
		render(<PdfLikeView canSend={false} />);
		act(() => useArtifactCommentsStore.getState().setShown({ key: KEY, id }));
		await userEvent.click(await screen.findByRole("button", { name: "Comment actions" }));
		expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Add to chat" })).not.toBeInTheDocument();
	});

	it("warns that deleting a thread's first comment deletes its replies too", async () => {
		const owner = { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" };
		const id = useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "selection", quote: "Ship on Friday." }, body: "Which Friday?" })!;
		useArtifactCommentsStore.getState().replyThread(KEY, id, "The 9th");
		render(<PdfLikeView />);
		act(() => useArtifactCommentsStore.getState().setShown({ key: KEY, id }));
		const [first] = await screen.findAllByRole("button", { name: "Comment actions" });
		await userEvent.click(first!);
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete this thread?" });
		expect(dialog).toHaveTextContent("Delete this thread?");
		expect(dialog).toHaveTextContent("Its 1 reply is deleted too.");
	});

	it("moves a note's pin with pages that scroll inside the view, and hides it once they scroll its text away", async () => {
		let textTop = 200;
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(40, textTop, 120, 16));
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			// The view and its pages' scroller both show 0 to 400.
			return this.dataset.testid ? new DOMRect(0, 0, 400, 400) : new DOMRect(0, 0, 0, 0);
		});
		act(() => {
			useArtifactCommentsStore.getState().addThread(KEY, { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" }, { place: { kind: "selection", quote: "Ship on Friday." }, body: "Say which Friday" });
		});
		render(<PdfLikeView />);
		const pin = await screen.findByRole("button", { name: /1/ });
		expect(pin.parentElement).toHaveStyle({ top: "200px" });

		textTop = 50;
		await act(async () => {
			screen.getByTestId("pages").dispatchEvent(new Event("scroll"));
			await new Promise((resolve) => requestAnimationFrame(resolve));
		});
		expect(screen.getByRole("button", { name: /1/ }).parentElement).toHaveStyle({ top: "50px" });

		textTop = -100;
		await act(async () => {
			screen.getByTestId("pages").dispatchEvent(new Event("scroll"));
			await new Promise((resolve) => requestAnimationFrame(resolve));
		});
		expect(screen.queryByRole("button", { name: /1/ })).not.toBeInTheDocument();
	});

	it("keeps the open thread and the reply being written when the last pin scrolls away", async () => {
		let textTop = 200;
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(40, textTop, 120, 16));
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			return this.dataset.testid ? new DOMRect(0, 0, 400, 400) : new DOMRect(0, 0, 0, 0);
		});
		act(() => {
			useArtifactCommentsStore.getState().addThread(KEY, { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" }, { place: { kind: "selection", quote: "Ship on Friday." }, body: "Say which Friday" });
		});
		render(<PdfLikeView />);
		await userEvent.click(await screen.findByRole("button", { name: /1/ }));
		const reply = await screen.findByRole("textbox");
		await userEvent.type(reply, "The 4th");
		textTop = -100;
		await act(async () => {
			screen.getByTestId("pages").dispatchEvent(new Event("scroll"));
			await new Promise((resolve) => requestAnimationFrame(resolve));
		});
		expect(document.querySelector("[data-artifact-note-pin]")).toBeNull();
		expect(screen.getByRole("textbox")).toBe(reply);
		expect(reply).toHaveFocus();
		expect(reply).toHaveValue("The 4th");
	});
});

describe("revealRange", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		document.body.replaceChildren();
	});

	/** A 400 px tall scroller showing 0 to 400, holding text at `textTop`. */
	function scrollerWith(textTop: number) {
		const scroller = document.createElement("div");
		scroller.style.overflowY = "auto";
		const text = document.createElement("p");
		text.textContent = "Ship on Friday.";
		scroller.append(text);
		document.body.append(scroller);
		vi.spyOn(scroller, "scrollHeight", "get").mockReturnValue(2000);
		vi.spyOn(scroller, "clientHeight", "get").mockReturnValue(400);
		vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 400));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, textTop, 120, 20));
		scroller.scrollTop = 500;
		const range = document.createRange();
		range.selectNodeContents(text.firstChild!);
		return { range, scroller };
	}

	it("scrolls text above or below the view to its middle", () => {
		const above = scrollerWith(-300);
		revealRange(above.range);
		// 300 up to the view's top, then 190 more to put 20 px of text in the middle of 400.
		expect(above.scroller.scrollTop).toBe(500 - 300 - 190);
		document.body.replaceChildren();
		vi.restoreAllMocks();

		const below = scrollerWith(900);
		revealRange(below.range);
		expect(below.scroller.scrollTop).toBe(500 + 900 - 190);
	});

	it("leaves text already in view where it is", () => {
		const { range, scroller } = scrollerWith(100);
		revealRange(range);
		expect(scroller.scrollTop).toBe(500);
	});
});

function DismissableCard() {
	const ref = useRef<HTMLDivElement>(null);
	useDismissShown(ref, true);
	return (
		<>
			<div data-artifact-comment-ui="" data-local-thread-card="" ref={ref}><textarea aria-label="Reply" /></div>
			<div role="menu" tabIndex={-1}>menu</div>
			<div data-artifact-comment-ui="" data-artifact-threads-footer="" data-testid="footer">footer</div>
		</>
	);
}

describe("useDismissShown", () => {
	afterEach(() => useArtifactCommentsStore.setState({ shown: null }));
	const shown = () => useArtifactCommentsStore.getState().shown;
	const escape = (target: Element) => {
		const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		target.dispatchEvent(event);
		return event;
	};

	it("keeps the card open on Esc in a reply with text, holding that Esc, and closes it once the reply is empty", () => {
		useArtifactCommentsStore.setState({ shown: { key: KEY, id: "t1" } });
		render(<DismissableCard />);
		const reply = screen.getByRole("textbox", { name: "Reply" }) as HTMLTextAreaElement;
		reply.value = "half a reply";
		expect(escape(reply).defaultPrevented).toBe(true);
		expect(shown()).not.toBeNull();
		reply.value = "";
		escape(reply);
		expect(shown()).toBeNull();
	});

	it("leaves Esc in an open menu to the menu", () => {
		useArtifactCommentsStore.setState({ shown: { key: KEY, id: "t1" } });
		render(<DismissableCard />);
		escape(screen.getByRole("menu"));
		expect(shown()).not.toBeNull();
	});

	it("closes on a press on the threads strip, which is outside the card", () => {
		useArtifactCommentsStore.setState({ shown: { key: KEY, id: "t1" } });
		render(<DismissableCard />);
		screen.getByTestId("footer").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		expect(shown()).toBeNull();
	});
});

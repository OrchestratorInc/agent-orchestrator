import { act, render as baseRender, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { createElement, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { registerPdfDocumentText } from "../../lib/pdf-document-text";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { TableFileView } from "../TableFileView";
import { TooltipProvider } from "../ui/tooltip";
import { findQuoteRange, LocalArtifactCommentMarks, LocalArtifactCommentsButton, LocalUnplacedNote, revealRange, stackPins, useDismissShown } from "./LocalArtifactComments";

const testQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function QueryWrapper({ children }: { children: ReactNode }) {
	const [client] = useState(testQueryClient);
	return createElement(QueryClientProvider, { client }, children);
}
const render = ((ui: ReactElement, options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: QueryWrapper, ...options })) as typeof baseRender;


const linkComments = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: { listArtifactShareComments: linkComments.list }, ready: true, baseUrl: "https://cp.test", userId: "u-1" }),
}));

/** A published code file as it is now, its lines drawn in a shadow tree; only those in `drawn` when given. */
function PublishedCodeView({ drawn, lines }: { drawn?: readonly number[]; lines: readonly string[] }) {
	const ref = useRef<HTMLDivElement>(null);
	const codeRef = useRef<HTMLElement>(null);
	const queue = useArtifactCommentQueue({ name: "report.pdf", path: "report.pdf", publishedSlug: "code-link", sessionId: "sess-pdf" });
	useLayoutEffect(() => {
		const root = codeRef.current!.shadowRoot ?? codeRef.current!.attachShadow({ mode: "open" });
		root.replaceChildren(...lines.flatMap((text, index) => {
			if (drawn && !drawn.includes(index + 1)) return [];
			const row = document.createElement("div");
			row.dataset.line = String(index + 1);
			row.textContent = text;
			return [row];
		}));
	}, [drawn, lines]);
	return (
		<TooltipProvider>
			<div ref={ref}><div data-file-line-count={lines.length}>{createElement("diffs-container", { ref: codeRef })}</div></div>
			<LocalArtifactCommentMarks containerRef={ref} queue={queue} />
		</TooltipProvider>
	);
}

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

/** A published file's comment box at the bottom of the view, on whichever thread is shown. */
function PublishedNote() {
	const queue = useArtifactCommentQueue({ name: "report.pdf", path: "report.pdf", publishedSlug: "code-link", sessionId: "sess-pdf" });
	return (
		<TooltipProvider>
			<LocalArtifactCommentsButton queueKey={queue.key} slug="code-link" />
			<LocalUnplacedNote queue={queue} />
		</TooltipProvider>
	);
}

describe("a published file's thread only on this computer", () => {
	afterEach(() => useArtifactCommentsStore.setState({ pending: {}, sending: [], shown: null }));

	it("opens marked as such while the link reads, and is replied to and deleted here", async () => {
		linkComments.list.mockResolvedValue({ notModified: false, etag: "\"r0-v1-all\"", snapshot: { version: 1, currentVersion: 1, revision: 0, you: { userId: "u-1", isOwner: true }, threads: [{
			id: "t1", version: 1, status: "open", anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "" }, createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
			comments: [{ id: "c1", threadId: "t1", clientId: "k1", author: { id: "u-2", name: "Sam" }, body: "On the page", createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false }],
		}] } });
		render(<PublishedNote />);
		let id = "";
		act(() => { id = useArtifactCommentsStore.getState().addThread(KEY, { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" }, { place: { kind: "file" }, body: "Note to self" }); });
		// The button counts both.
		await waitFor(() => expect(screen.getByTestId("local-artifact-comments-count")).toHaveTextContent("2"));

		act(() => useArtifactCommentsStore.getState().setShown({ key: KEY, id: "t1" }));
		expect(await screen.findByText("On the page")).toBeInTheDocument();
		expect(screen.queryByText("Only on this computer")).not.toBeInTheDocument();

		act(() => useArtifactCommentsStore.getState().setShown({ key: KEY, id }));
		expect(await screen.findByText("Note to self")).toBeInTheDocument();
		expect(screen.getByText("Only on this computer")).toBeInTheDocument();
		await userEvent.type(screen.getByRole("textbox", { name: /^Reply/ }), "And the intro");
		await userEvent.click(screen.getByRole("button", { name: "Send reply" }));
		expect(useArtifactCommentsStore.getState().pending[KEY]?.threads?.[0]?.comments.map((comment) => comment.body)).toEqual(["Note to self", "And the intro"]);

		await userEvent.click(screen.getAllByRole("button", { name: "Comment actions" })[0]!);
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		await userEvent.click(within(await screen.findByRole("dialog", { name: "Delete this thread?" })).getByRole("button", { name: /^Delete/ }));
		await waitFor(() => expect(useArtifactCommentsStore.getState().pending[KEY]?.threads ?? []).toEqual([]));
	});
});

describe("LocalArtifactCommentMarks", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null, outdated: {}, elements: {} });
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

	it("marks a line thread on the link's current version outdated once the file is edited, or loses the line, without being republished", async () => {
		linkComments.list.mockResolvedValue({ notModified: false, etag: "\"r0-v1-all\"", snapshot: { version: 1, currentVersion: 1, revision: 0, you: { userId: "u-1", isOwner: true }, threads: [{
			id: "t1", version: 1, status: "open", anchor: { path: "body>main:1>pre:1>code:1>span:3", tag: "span", textHash: "cb58067869305738", excerpt: "return total;", kind: "lines", lines: { start: 3, end: 3 } },
			createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
			comments: [{ id: "c1", threadId: "t1", clientId: "k1", author: { id: "u-2", name: "Sam" }, body: "Round it", createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false }],
		}] } });
		const published = ["let total = 0;", "total += 1;", "return total;"];
		const view = render(<PublishedCodeView lines={published} />);
		const pins = () => document.querySelectorAll("[data-artifact-note-pin]").length;
		await waitFor(() => expect(pins()).toBe(1));
		expect(outdatedIds()).toEqual([]);
		view.rerender(<PublishedCodeView lines={["// Adds one", ...published]} />);
		await waitFor(() => expect(outdatedIds()).toEqual(["t1"]));
		await waitFor(() => expect(pins()).toBe(0));
		view.rerender(<PublishedCodeView lines={published} />);
		await waitFor(() => expect(outdatedIds()).toEqual([]));
		await waitFor(() => expect(pins()).toBe(1));
		// Not drawn now, but still in the file.
		view.rerender(<PublishedCodeView drawn={[1]} lines={published} />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
		expect(outdatedIds()).toEqual([]);
		view.rerender(<PublishedCodeView drawn={[1]} lines={published.slice(0, 2)} />);
		await waitFor(() => expect(outdatedIds()).toEqual(["t1"]));
	});

	it("marks a thread outdated once any of its lines this computer kept changes or is gone", async () => {
		linkComments.list.mockResolvedValue({ notModified: false, etag: "\"r0-v1-all\"", snapshot: { version: 1, currentVersion: 1, revision: 0, you: { userId: "u-1", isOwner: true }, threads: [{
			id: "t1", version: 1, status: "open", anchor: { path: "body>main:1>pre:1>code:1>span:1", tag: "span", textHash: "cb58067869305738", excerpt: "let total = 0;", kind: "lines", lines: { start: 1, end: 2 } },
			createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
			comments: [{ id: "c1", threadId: "t1", clientId: "k1", author: { id: "u-1", name: "Me" }, body: "Shorten", createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false }],
		}] } });
		useArtifactCommentsStore.setState({ elements: { t1: { key: KEY, text: "let total = 0;\ntotal += 1;", at: Date.now() } } });
		const published = ["let total = 0;", "total += 1;", "return total;"];
		const view = render(<PublishedCodeView lines={published} />);
		await screen.findByRole("button", { name: /1/ });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
		expect(outdatedIds()).toEqual([]);
		view.rerender(<PublishedCodeView lines={["let total = 0;", "return total;"]} />);
		await waitFor(() => expect(outdatedIds()).toEqual(["t1"]));
		view.rerender(<PublishedCodeView lines={published} />);
		await waitFor(() => expect(outdatedIds()).toEqual([]));
		view.rerender(<PublishedCodeView lines={published.slice(0, 1)} />);
		await waitFor(() => expect(outdatedIds()).toEqual(["t1"]));
	});

	it("marks a thread outdated once the end of a long line this computer kept changes", async () => {
		const line = `const names = [${"\"one name of many\", ".repeat(10)}];`;
		linkComments.list.mockResolvedValue({ notModified: false, etag: "\"r0-v1-all\"", snapshot: { version: 1, currentVersion: 1, revision: 0, you: { userId: "u-1", isOwner: true }, threads: [{
			id: "t1", version: 1, status: "open", anchor: { path: "body>main:1>pre:1>code:1>span:1", tag: "span", textHash: "cb58067869305738", excerpt: line.slice(0, 120), kind: "lines", lines: { start: 1, end: 1 } },
			createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
			comments: [{ id: "c1", threadId: "t1", clientId: "k1", author: { id: "u-1", name: "Me" }, body: "Shorten", createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false }],
		}] } });
		useArtifactCommentsStore.setState({ elements: { t1: { key: KEY, text: line, at: Date.now() } } });
		const view = render(<PublishedCodeView lines={[line]} />);
		await screen.findByRole("button", { name: /1/ });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
		expect(outdatedIds()).toEqual([]);
		view.rerender(<PublishedCodeView lines={[line.replace("];", "].sort();")]} />);
		await waitFor(() => expect(outdatedIds()).toEqual(["t1"]));
	});

	it("tells a thread on several lines by the first of them, which is where its pin is", async () => {
		linkComments.list.mockResolvedValue({ notModified: false, etag: "\"r0-v1-all\"", snapshot: { version: 1, currentVersion: 1, revision: 0, you: { userId: "u-1", isOwner: true }, threads: [{
			id: "t1", version: 1, status: "open", anchor: { path: "body>main:1>pre:1>code:1>span:1", tag: "span", textHash: "cb58067869305738", excerpt: "let total = 0;", kind: "lines", lines: { start: 1, end: 2 } },
			createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
			comments: [{ id: "c1", threadId: "t1", clientId: "k1", author: { id: "u-2", name: "Sam" }, body: "> let total = 0;\n> total += 1;\n\nShorten", createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false }],
		}] } });
		const published = ["let total = 0;", "total += 1;"];
		const view = render(<PublishedCodeView lines={published} />);
		await screen.findByRole("button", { name: /1/ });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
		expect(outdatedIds()).toEqual([]);
		view.rerender(<PublishedCodeView lines={["let sum = 0;", "sum += 1;"]} />);
		await waitFor(() => expect(outdatedIds()).toEqual(["t1"]));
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

describe("findQuoteRange", () => {
	afterEach(() => document.body.replaceChildren());

	it("prefers standalone sum over checksum after an earlier edit", () => {
		document.body.innerHTML = "<p>Use checksum first, then sum here.</p>";
		const range = findQuoteRange(document.body, "sum")!;
		expect(range.toString()).toBe("sum");
		expect(range.startOffset).toBe(25);
	});

	it("treats Unicode letters and numbers on either side as part of the surrounding word", () => {
		document.body.innerHTML = "<p>résum sumβ sum٣ αsum 𐐀sum sum𐐀 (sum)</p>";
		const range = findQuoteRange(document.body, "sum")!;
		expect(range.toString()).toBe("sum");
		expect(range.startOffset).toBe(34);
	});

	it("still locates intentional fragments when no standalone match exists", () => {
		document.body.innerHTML = "<p>Only checksum appears here.</p>";
		const range = findQuoteRange(document.body, "sum")!;
		expect(range.toString()).toBe("sum");
		expect(range.startOffset).toBe(10);
	});

	it("treats inline-split letters as the same word and separate blocks as boundaries", () => {
		document.body.innerHTML = "<p><span>check</span><span>sum</span></p><p>sum</p>";
		const range = findQuoteRange(document.body, "sum")!;
		expect(range.startContainer.parentElement?.tagName).toBe("P");
		expect(range.toString()).toBe("sum");
	});

	it("preserves whitespace-only text nodes as word boundaries across inline elements", () => {
		document.body.innerHTML = "<p><em>sum</em> <strong>total</strong>, sum</p>";
		const outside = findQuoteRange(document.body, "sum")!;
		expect(outside.startContainer.parentElement?.tagName).toBe("EM");
		expect(outside.toString()).toBe("sum");

		document.body.innerHTML = "<p><em>sum </em><strong>total</strong>, sum</p>";
		const inside = findQuoteRange(document.body, "sum")!;
		expect(inside.startContainer.parentElement?.tagName).toBe("EM");
		expect(inside.toString()).toBe("sum");
	});
});

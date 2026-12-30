import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { useArtifactZoomController, useArtifactZoomState } from "../../lib/artifact-zoom";
import { PDF_DOCUMENT_TEXT_EVENT, pdfDocumentText } from "../../lib/pdf-document-text";
import { heldArtifactNoteIds } from "../chat/ArtifactNotesCards";
import { cn } from "../../lib/utils";
import type { ArtifactCommentThread } from "../../../shared/artifact-comments";
import { selectionToolbarClass } from "../../lib/selection-toolbar";
import { threadNoteText, useArtifactCommentsStore, type LocalArtifactThread, type PendingArtifactComment } from "../../stores/artifact-comments-store";
import { ArtifactCommentChatContext, ThreadView, type ArtifactCommentChat, type ArtifactThreadActions, type Viewer } from "./ArtifactCommentsPanel";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ArtifactCommentsCountButton } from "./ArtifactCommentsCountButton";
import { placeBeside, useArtifactOverlay } from "./artifact-overlay";
import { useArtifactComments } from "./useArtifactComments";

const HIGHLIGHT_NAME = "artifact-comment-pending";
/** How long a view stays still before text it does not show counts as gone from the file. */
const OUTDATED_SETTLE_MS = 500;
/** A pin's height and the gap under it. */
const PIN_STEP_PX = 26;

/** Pins from the top down, each that would cover the one above moved to just under it. */
export function stackPins<Pin extends { number: number; top: number }>(pins: readonly Pin[]): Pin[] {
	let next = Number.NEGATIVE_INFINITY;
	return [...pins].sort((a, b) => a.top - b.top || a.number - b.number).map((pin) => {
		const top = Math.max(pin.top, next);
		next = top + PIN_STEP_PX;
		return { ...pin, top };
	});
}

type HighlightRegistry = { delete: (name: string) => void; set: (name: string, highlight: unknown) => void };

function highlights(): { Highlight?: new (...ranges: Range[]) => unknown; registry?: HighlightRegistry } {
	const api = globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown; CSS?: { highlights?: HighlightRegistry } };
	return { Highlight: api.Highlight, registry: api.CSS?.highlights };
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const BLOCK_ELEMENT = "p,li,td,th,h1,h2,h3,h4,h5,h6,pre,blockquote,div,section,article,header,footer,aside,dt,dd,figcaption";

function codePointBefore(value: string, offset: number): string {
	if (offset <= 0) return "";
	const code = value.charCodeAt(offset - 1);
	if (code >= 0xdc00 && code <= 0xdfff && offset >= 2) return value.slice(offset - 2, offset);
	return value[offset - 1]!;
}

function codePointAfter(value: string, offset: number): string {
	if (offset >= value.length) return "";
	return String.fromCodePoint(value.codePointAt(offset)!);
}

function hasInterveningWhitespace(
	edge: { node: Text; offset: number },
	neighbor: { node: Text; offset: number },
	direction: "before" | "after",
): boolean {
	const range = document.createRange();
	if (direction === "before") {
		range.setStart(neighbor.node, neighbor.offset + 1);
		range.setEnd(edge.node, edge.offset);
	} else {
		range.setStart(edge.node, edge.offset + 1);
		range.setEnd(neighbor.node, neighbor.offset);
	}
	return /\s/.test(range.toString());
}

function hasAdjacentWordChar(
	edge: { node: Text; offset: number },
	neighbor: { node: Text; offset: number } | undefined,
	direction: "before" | "after",
): boolean {
	const char = direction === "before"
		? codePointBefore(edge.node.data, edge.offset)
		: codePointAfter(edge.node.data, edge.offset + 1);
	if (char) return WORD_CHAR.test(char);
	if (!neighbor || neighbor.node === edge.node) return false;
	const neighborChar = direction === "before"
		? codePointBefore(neighbor.node.data, neighbor.node.data.length)
		: codePointAfter(neighbor.node.data, 0);
	if (!neighborChar || !WORD_CHAR.test(neighborChar)) return false;
	const edgeAtBoundary = direction === "before" ? neighbor.offset === neighbor.node.data.length - 1 : neighbor.offset === 0;
	if (!edgeAtBoundary) return false;
	if (edge.node.parentElement?.closest(BLOCK_ELEMENT) !== neighbor.node.parentElement?.closest(BLOCK_ELEMENT)) return false;
	return !hasInterveningWhitespace(edge, neighbor, direction);
}

/**
 * The first range in `container` whose text reads as `quote`, ignoring
 * whitespace: the text a reader selected, found again in the page. A
 * selection's text and the page's differ only in the spaces and line breaks
 * between blocks, so those are left out of the match. Prefers a standalone
 * whole-word match over a substring inside a longer Unicode word, falling
 * back to the first substring match so fragments and edited files stay placed.
 */
export function findQuoteRange(container: HTMLElement, quote: string, index?: QuoteIndex): Range | null {
	const wanted = quote.replace(/\s+/g, "");
	if (!wanted) return null;
	const { at, text } = index ?? quoteIndex(container);
	const startsWithWord = WORD_CHAR.test(codePointAfter(wanted, 0));
	const endsWithWord = WORD_CHAR.test(codePointBefore(wanted, wanted.length));
	let fallback = -1;
	let chosen = -1;
	for (let from = 0; from <= text.length - wanted.length; ) {
		const start = text.indexOf(wanted, from);
		if (start < 0) break;
		if (fallback < 0) fallback = start;
		const end = start + wanted.length;
		const first = at[start]!;
		const last = at[end - 1]!;
		const standalone = (!startsWithWord || !hasAdjacentWordChar(first, at[start - 1], "before"))
			&& (!endsWithWord || !hasAdjacentWordChar(last, at[end], "after"));
		if (standalone) {
			chosen = start;
			break;
		}
		from = start + 1;
	}
	const match = chosen >= 0 ? chosen : fallback;
	if (match < 0) return null;
	const first = at[match]!;
	const last = at[match + wanted.length - 1]!;
	const range = document.createRange();
	range.setStart(first.node, first.offset);
	range.setEnd(last.node, last.offset + 1);
	return range;
}

/** The container's text without whitespace, and where each character came from. */
export type QuoteIndex = { text: string; at: { node: Text; offset: number }[] };

/** Built once to find several quotes in the same text (findQuoteRange). */
export function quoteIndex(container: HTMLElement): QuoteIndex {
	const at: { node: Text; offset: number }[] = [];
	let text = "";
	const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
		if (node.parentElement?.closest("[data-artifact-comment-ui]")) continue;
		const value = node.data;
		for (let index = 0; index < value.length; index += 1) {
			if (/\s/.test(value[index]!)) continue;
			text += value[index];
			at.push({ node, offset: index });
		}
	}
	return { text, at };
}

/** Inside the comments' own pins, popover or bar, which are not the page's text. */
function ownUi(node: Node): boolean {
	const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
	return Boolean(element?.closest("[data-artifact-comment-ui]"));
}

/** The person, as an unpublished file's threads name them: You. */
const LOCAL_VIEWER: Viewer = { userId: "local", isOwner: true };

/** An unpublished file's thread in the published threads' shape, so it is drawn the same way. */
export function localThreadAsShared(thread: LocalArtifactThread, you: string): ArtifactCommentThread {
	const author = { id: LOCAL_VIEWER.userId, name: "" };
	const sentAt = thread.sent && thread.sent.text === threadNoteText(thread) ? thread.sent.at : null;
	return {
		id: thread.id,
		version: 0,
		status: thread.resolvedAt ? "resolved" : "open",
		anchor: { path: "", tag: "", textHash: "", excerpt: "" },
		createdAt: thread.createdAt,
		updatedAt: thread.resolvedAt ?? thread.createdAt,
		resolvedBy: thread.resolvedAt ? { id: LOCAL_VIEWER.userId, name: you } : null,
		resolvedAt: thread.resolvedAt ?? null,
		sentToAgentAt: sentAt,
		sentToAgentCount: sentAt ? 1 : 0,
		comments: thread.comments.map((comment) => ({
			id: comment.id, threadId: thread.id, author, clientId: comment.id, body: comment.body,
			createdAt: comment.createdAt, editedAt: comment.editedAt ?? null, deleted: false,
		})),
	};
}

/** Replies and edits typed but not sent, by thread or comment, so closing the card loses none. */
const threadDrafts = new Map<string, string>();

/** A thread on an unpublished file, opened from its pin; Esc or a press elsewhere closes it. */
export function ShownLocalNote({ className, comment, queue }: { className?: string; comment: PendingArtifactComment; queue: ArtifactCommentQueue }) {
	const { t } = useTranslation();
	const { canSend, key, owner } = queue;
	const threadId = comment.id;
	const local = queue.threads.find((thread) => thread.id === threadId);
	// A published file's thread still only on this computer is this computer's own.
	const onlyHere = queue.publishedWithoutComments || Boolean(queue.published?.onlyHere.has(threadId));
	const published = onlyHere ? null : queue.published;
	const you = t("artifactComments.you");
	const thread = useMemo(() => (published ? published.thread(threadId) ?? null : local ? localThreadAsShared(local, you) : null), [local, published, threadId, you]);
	const actions = useMemo(() => {
		if (published) return { ...published.actions, drafts: threadDrafts };
		const store = () => useArtifactCommentsStore.getState();
		return {
			reply: async (id: string, body: string) => store().replyThread(key, id, body),
			setStatus: async (id: string, status: "open" | "resolved") => store().setThreadResolved(key, id, status === "resolved"),
			edit: async (commentId: string, body: string) => store().editThreadComment(key, threadId, commentId, body),
			remove: async (commentId: string) => store().deleteThreadComment(key, threadId, commentId),
			markSent: async () => undefined,
			removesThread: true,
			drafts: threadDrafts,
		} as unknown as ArtifactThreadActions;
	}, [key, published, threadId]);
	const chat = useMemo<ArtifactCommentChat | null>(() => (canSend ? {
		addToChat: (id, commentId) => {
			const held = heldArtifactNoteIds(owner.sessionId, owner.hostId);
			if (!published) return useArtifactCommentsStore.getState().addThreadToChat(key, id, commentId, held);
			const shown = queue.threads.find((item) => item.id === id);
			if (shown) useArtifactCommentsStore.getState().addSharedThreadToChat(key, owner, shown, commentId, held);
		},
	} : null), [canSend, key, owner, published, queue.threads]);
	if (!thread) return null;
	const quote = comment.place.kind === "selection" ? comment.place.quote : undefined;
	return (
		// A long thread scrolls inside the room it is given, its reply box with it.
		<div className={cn(selectionToolbarClass, "board-scrollbar max-h-[calc(100vh-2rem)] min-h-0 w-80 max-w-full flex-col flex-nowrap items-stretch gap-3 overflow-y-auto rounded-(--radius-overlay) p-3", className)} data-artifact-comment-ui="" data-local-thread-card="" data-testid="local-thread-card">
			{quote ? <blockquote className="line-clamp-3 border-l-2 border-border-strong pl-2.5 text-xs leading-5 break-words text-muted-foreground">{quote}</blockquote> : null}
			{onlyHere ? <p className="text-xs text-muted-foreground">{t("artifactComments.local.onlyHere")}</p> : null}
			<ArtifactCommentChatContext.Provider value={chat}>
				<ThreadView comments={actions} thread={thread} viewer={published?.viewer ?? LOCAL_VIEWER} />
			</ArtifactCommentChatContext.Provider>
		</div>
	);
}

/** Whether a typed reply or edit in a thread card keeps an Esc at `target` from closing the card. */
export function escapeHeldByThreadDraft(target: EventTarget | null): boolean {
	return target instanceof HTMLTextAreaElement && Boolean(target.value.trim()) && Boolean(target.closest("[data-local-thread-card]"));
}

/** Closes the open comment popover on Esc or a press outside it. */
export function useDismissShown(cardRef: RefObject<HTMLElement | null>, open: boolean) {
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	useEffect(() => {
		if (!open) return;
		// A dialog over it is its own: Esc and presses there leave the popover open.
		// The dialog it is shown in (a preview, full screen) is not one of those.
		const inDialog = (target: EventTarget | null) => {
			const dialog = target instanceof Element ? target.closest("[role='dialog'], [role='alertdialog']") : null;
			return Boolean(dialog && !(cardRef.current && dialog.contains(cardRef.current)));
		};
		const onKeyDown = (event: KeyboardEvent) => {
			// An Escape that ends an IME composition is the editor's, not a close.
			if (event.key !== "Escape" || event.isComposing || inDialog(event.target)) return;
			// An open ⋯ menu closes on Esc by itself.
			if (event.target instanceof Element && event.target.closest("[role='menu']")) return;
			if (escapeHeldByThreadDraft(event.target)) {
				event.preventDefault();
				return;
			}
			event.preventDefault();
			setShown(null);
		};
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target as Element | null;
			// Presses on a thread's menu or on a pin keep the card open; ones on the threads strip do not.
			const kept = target?.closest?.("[data-artifact-comment-ui], [data-artifact-note-pin], [role='menu']");
			if (cardRef.current?.contains(target) || (kept && !kept.hasAttribute("data-artifact-threads-footer")) || inDialog(target)) return;
			setShown(null);
		};
		document.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			document.removeEventListener("keydown", onKeyDown, true);
			document.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [cardRef, open, setShown]);
}

const SHOWN_GAP = 6;

/** Scrolls a thread's text to the middle of its scroller when it is out of view, so its card opens beside it. */
export function revealRange(range: Range): void {
	const start = range.startContainer;
	let scroller = (start.nodeType === Node.ELEMENT_NODE ? start as Element : start.parentElement)?.parentElement ?? null;
	while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
	if (!scroller) return;
	const text = range.getBoundingClientRect();
	const view = scroller.getBoundingClientRect();
	if (text.top >= view.top && text.bottom <= view.bottom) return;
	scroller.scrollTop += text.top - view.top - Math.max(0, (view.height - text.height) / 2);
}

/** The popover of the comment shown on the rendered page: under its text, or above it without room, following it as the page scrolls. */
function ShownCommentPopover({ comment, queue, range }: { comment: PendingArtifactComment; queue: ArtifactCommentQueue; range: Range }) {
	const cardRef = useRef<HTMLDivElement>(null);
	const overlay = useArtifactOverlay();
	useDismissShown(cardRef, true);
	// Only as it opens, not on every scroll.
	const revealed = useRef(false);
	useLayoutEffect(() => {
		if (revealed.current) return;
		revealed.current = true;
		revealRange(range);
	}, [range]);
	useLayoutEffect(() => {
		const card = cardRef.current;
		if (!card) return;
		const place = () => {
			const at = placeBeside(overlay, range.getBoundingClientRect(), card.offsetWidth, card.offsetHeight, SHOWN_GAP);
			card.style.top = `${at.top}px`;
			card.style.left = `${at.left}px`;
			card.style.maxHeight = `${at.maxHeight}px`;
		};
		place();
		document.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		// Its box grows as the comment wraps: placed again, so it stays in view.
		const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
		resized?.observe(card);
		return () => {
			document.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
			resized?.disconnect();
		};
	}, [overlay, range]);
	return createPortal(
		<div
			className="fixed flex flex-col"
			data-artifact-comment-ui=""
			ref={cardRef}
			// No higher: its "Delete this thread?" dialog opens over it.
			style={{ left: 0, top: 0, zIndex: "var(--z-overlay)" }}
		>
			<ShownLocalNote comment={comment} queue={queue} />
		</div>,
		overlay.container,
	);
}

/** Whether text is scrolled out of a scroller inside the view of its own, as a PDF's pages are. */
function scrolledAway(container: HTMLElement, range: Range): boolean {
	const start = range.startContainer;
	const element = start.nodeType === Node.ELEMENT_NODE ? start as Element : start.parentElement;
	const scroller = element?.closest("[data-artifact-scroll]");
	if (!scroller || scroller === container || !container.contains(scroller)) return false;
	const rect = range.getBoundingClientRect();
	const view = scroller.getBoundingClientRect();
	return rect.bottom < view.top || rect.top > view.bottom;
}

/** A code view's row for a line, drawn inside its own shadow tree. */
function codeLineRow(container: HTMLElement, line: number): HTMLElement | null {
	const rows = container.querySelector("diffs-container")?.shadowRoot;
	return rows?.querySelector<HTMLElement>(`[data-line="${line}"][data-line-type]`) ?? rows?.querySelector<HTMLElement>(`[data-line="${line}"]`) ?? null;
}

/** Tints unsent notes' text and pins them in the right margin until they are sent or removed. */
export function LocalArtifactCommentMarks({ containerRef, queue }: { containerRef: RefObject<HTMLElement | null>; queue: ArtifactCommentQueue }) {
	const { t } = useTranslation();
	const queueKey = queue.key;
	const comments = queue.comments;
	const checkedLines = queue.checkedLines;
	const toggleShown = useArtifactCommentsStore((state) => state.toggleShown);
	const setOutdated = useArtifactCommentsStore((state) => state.setOutdated);
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === queueKey ? state.shown.id : null));
	const [pins, setPins] = useState<{ id: string; number: number; top: number }[]>([]);
	// Each pinned comment's text in the page, for its popover.
	const [found, setFound] = useState<Map<string, Range>>(() => new Map());
	useLayoutEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		const numbered = comments.map((comment, index) => ({ comment, number: index + 1 }));
		const quoted = numbered.filter(({ comment }) => comment.place.kind === "selection");
		// A code or JSON file's line notes, beside their first line while it is drawn.
		const lined = numbered.filter(({ comment }) => comment.place.kind === "line");
		// A published line thread is outdated once one of its lines known here holds other text, or is gone.
		const checked = lined.filter(({ comment }) => checkedLines.has(comment.id) && comment.place.kind === "line" && comment.place.code);
		const checkedIds = new Set(checked.map(({ comment }) => comment.id));
		const withLines = (ids: readonly string[], changed: readonly string[] | null) => {
			const known = changed ?? (useArtifactCommentsStore.getState().outdated[queueKey] ?? []).filter((id) => checkedIds.has(id));
			return [...ids.filter((id) => !checkedIds.has(id)), ...known];
		};
		const { Highlight, registry } = highlights();
		let frame = 0;
		let settle = 0;
		// A PDF's whole text without whitespace, once read.
		let pdfText: string | undefined;
		let pdfRead: Promise<string> | undefined;
		// Code rows live in a shadow tree the page's observers miss: watch it so a growing row moves its pins.
		let watchedRows: ShadowRoot | null = null;
		const watchRows = () => {
			const rows = lined.length > 0 ? container.querySelector("diffs-container")?.shadowRoot : null;
			if (!rows || rows === watchedRows) return;
			watchedRows = rows;
			rowMutations?.observe(rows, { childList: true, subtree: true });
			for (const child of rows.children) resize?.observe(child);
		};
		const place = () => {
			watchRows();
			const lineCount = Number(container.querySelector<HTMLElement>("[data-file-line-count]")?.dataset.fileLineCount ?? Number.POSITIVE_INFINITY);
			// Lines are read only where they are drawn, in code view.
			const changedLines = container.querySelector("diffs-container") ? checked.flatMap(({ comment }) => {
				if (comment.place.kind !== "line" || !comment.place.code) return [];
				const { line } = comment.place;
				const code = comment.place.code.split("\n");
				// The file no longer has the lines.
				if (line + code.length - 1 > lineCount) return [comment.id];
				const rows = code.map((_text, at) => codeLineRow(container, line + at));
				if (rows.some((row, at) => row && !(row.textContent ?? "").replace(/\s+/g, "").includes(code[at]!.replace(/\s+/g, "")))) return [comment.id];
				// A line not drawn now keeps what was known of it.
				return rows.includes(null) && (useArtifactCommentsStore.getState().outdated[queueKey] ?? []).includes(comment.id) ? [comment.id] : [];
			}) : null;
			// The page's text is read once for every comment.
			const index = quoted.length > 0 ? quoteIndex(container) : undefined;
			const found = quoted.flatMap(({ comment, number }) => {
				const range = comment.place.kind === "selection" ? findQuoteRange(container, comment.place.quote, index) : null;
				return range ? [{ id: comment.id, number, range }] : [];
			});
			// Code view (a shadow tree this search does not read), a sorted table (rows out of order) and a text drawn in part cannot tell that a quote is gone.
			if (container.querySelector("diffs-container, [data-table-sorted], [data-drawn-in-part]")) {
				window.clearTimeout(settle);
				const placed = new Set(found.map(({ id }) => id));
				const before = useArtifactCommentsStore.getState().outdated[queueKey] ?? [];
				setOutdated(queueKey, withLines(before.filter((id) => !placed.has(id)), changedLines));
			}
			// Once shown (not loading or an error), a quote the file no longer has makes its thread outdated.
			else if (!container.querySelector("[data-file-panel-message]")) {
				const placed = new Set(found.map(({ id }) => id));
				const missing = quoted.filter(({ comment }) => !placed.has(comment.id));
				const before = useArtifactCommentsStore.getState().outdated[queueKey] ?? [];
				// Text drawn since is current at once; text not drawn yet is not outdated until known.
				setOutdated(queueKey, withLines(before.filter((id) => missing.some(({ comment }) => comment.id === id)), changedLines));
				window.clearTimeout(settle);
				const pdf = container.querySelector("[data-pdf-document]");
				if (pdf) {
					// A PDF draws only the pages near view: the rest is read from the file.
					const read = pdfDocumentText(pdf);
					// A rewritten PDF is read again, and the old one's text is dropped.
					if (read !== pdfRead) {
						pdfRead = read;
						pdfText = undefined;
						read?.then((text) => {
							if (read !== pdfRead) return;
							pdfText = text.replace(/\s+/g, "");
							later();
						}, () => undefined);
					}
					if (pdfText !== undefined) {
						const text = pdfText;
						setOutdated(queueKey, withLines(missing.flatMap(({ comment }) => (comment.place.kind === "selection" && !text.includes(comment.place.quote.replace(/\s+/g, "")) ? [comment.id] : [])), changedLines));
					}
				} else if (missing.length > 0) {
					// A view still drawing after its text arrived: outdated once it has settled.
					settle = window.setTimeout(() => setOutdated(queueKey, withLines(missing.map(({ comment }) => comment.id), changedLines)), OUTDATED_SETTLE_MS);
				}
			}
			if (Highlight && registry) {
				if (found.length > 0) registry.set(HIGHLIGHT_NAME, new Highlight(...found.map(({ range }) => range)));
				else registry.delete(HIGHLIGHT_NAME);
			}
			const box = container.getBoundingClientRect();
			const lines = lined.flatMap(({ comment, number }) => {
				const row = comment.place.kind === "line" && !changedLines?.includes(comment.id) ? codeLineRow(container, comment.place.line) : null;
				return row ? [{ id: comment.id, number, top: row.getBoundingClientRect().top - box.top + container.scrollTop }] : [];
			});
			const quotes = found.filter(({ range }) => !scrolledAway(container, range));
			setPins(stackPins([...quotes.map(({ id, number, range }) => ({ id, number, top: range.getBoundingClientRect().top - box.top + container.scrollTop })), ...lines]));
			setFound(new Map(found.map(({ id, range }) => [id, range])));
		};
		const later = () => {
			window.cancelAnimationFrame(frame);
			frame = window.requestAnimationFrame(place);
		};
		// The page renders after its text arrives, and reflows as the pane resizes.
		// Its own pins and popover changing do not move the text.
		const mutations = typeof MutationObserver === "undefined" || quoted.length + lined.length === 0 ? null : new MutationObserver((list) => {
			if (list.some((mutation) => !ownUi(mutation.target))) later();
		});
		mutations?.observe(container, { attributeFilter: ["data-file-line-count"], childList: true, subtree: true, characterData: true });
		const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
		resize?.observe(container);
		const rowMutations = typeof MutationObserver === "undefined" || lined.length === 0 ? null : new MutationObserver(later);
		place();
		// Code draws its lines in its own shadow tree, which grows the content as they arrive.
		if (lined.length > 0 && container.firstElementChild) resize?.observe(container.firstElementChild);
		// Nested scrollers (a PDF's pages) move the pins; the view's own scroll carries them already.
		const scrolled = (event: Event) => {
			if (event.target !== container) later();
		};
		if (quoted.length + lined.length > 0) container.addEventListener("scroll", scrolled, true);
		if (quoted.length > 0) container.addEventListener(PDF_DOCUMENT_TEXT_EVENT, later);
		return () => {
			container.removeEventListener("scroll", scrolled, true);
			container.removeEventListener(PDF_DOCUMENT_TEXT_EVENT, later);
			window.cancelAnimationFrame(frame);
			window.clearTimeout(settle);
			mutations?.disconnect();
			rowMutations?.disconnect();
			resize?.disconnect();
			highlights().registry?.delete(HIGHLIGHT_NAME);
		};
	}, [checkedLines, comments, containerRef, queueKey, setOutdated]);
	useEffect(() => () => setOutdated(queueKey, []), [queueKey, setOutdated]);
	const container = containerRef.current;
	const shownIndex = shownId ? comments.findIndex((comment) => comment.id === shownId) : -1;
	const shownComment = shownIndex >= 0 ? comments[shownIndex]! : null;
	const shownRange = shownId ? found.get(shownId) : undefined;
	const popover = shownComment && shownRange ? <ShownCommentPopover comment={shownComment} key={shownId} queue={queue} range={shownRange} /> : null;
	// Text the file no longer has: the note still opens, at the bottom of the view.
	const lost = shownComment && !shownRange && shownComment.place.kind === "selection" ? <UnplacedNoteBox comment={shownComment} key={shownComment.id} queue={queue} /> : null;
	const marks = container && pins.length > 0 ? createPortal(
		<div className="pointer-events-none absolute inset-x-0 top-0 h-0" data-artifact-comment-ui="">
			{pins.map((pin) => (
				// The filled button's stylesheet sets position: relative, beating an absolute class: a wrapper holds the place.
				<span className="pointer-events-auto absolute right-2 flex" data-artifact-note-pin="" key={pin.id} style={{ top: pin.top }}>
					<Button
						aria-label={t("chat.annotation.badge", { number: pin.number })}
						aria-pressed={pin.id === shownId}
						className="text-xs font-medium tabular-nums"
						onClick={() => toggleShown(queueKey, pin.id)}
						onMouseDown={(event) => event.preventDefault()}
						shape="pin"
						size="icon-xs"
						type="button"
						// Light pins; the open one is blue.
						variant={pin.id === shownId ? "accent" : "primary"}
					>
						{pin.number}
					</Button>
				</span>
			))}
		</div>,
		container,
	) : null;
	// Apart from the pins, so it stays open as it is when the last of them scrolls away.
	return <>{marks}{popover}{lost}</>;
}

/** A note with no place on the page, opened from the chat box or the thread list: its box floats at the bottom of the view. */
export function LocalUnplacedNote({ elementsDrawn = false, mediaDrawn = false, queue }: { elementsDrawn?: boolean; mediaDrawn?: boolean; queue: ArtifactCommentQueue }) {
	const { comments, key } = queue;
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	const shown = shownId ? comments.find((comment) => comment.id === shownId && (comment.place.kind === "file" || comment.place.kind === "line" || (comment.place.kind === "described" && !(elementsDrawn && comment.place.path)) || (comment.place.kind === "media" && !mediaDrawn))) : undefined;
	return shown ? <UnplacedNoteBox comment={shown} key={shown.id} queue={queue} /> : null;
}

/** An open note's box at the bottom of the view, for a note with no place to show beside. `waiting`: the page has not yet said where the comment is; a loader holds its place. */
export function UnplacedNoteBox({ comment, queue, waiting = false }: { comment: PendingArtifactComment; queue: ArtifactCommentQueue; waiting?: boolean }) {
	const boxRef = useRef<HTMLDivElement>(null);
	useDismissShown(boxRef, true);
	const { available: zoomable } = useArtifactZoomState(useArtifactZoomController());
	// Above the bar at the foot of the file: the zoom controls, and the threads' controls any thread brings.
	const footer = queue.threads.length > 0;
	return (
		<div className={cn("pointer-events-none absolute inset-x-0 top-4 z-10 flex items-end justify-center px-3", zoomable || footer ? "bottom-14" : "bottom-4")} data-artifact-comment-ui="">
			{/* As wide as chat's box, or the view where a narrow panel holds less; no taller than the view. */}
			<div className="pointer-events-auto flex max-h-full w-full max-w-80 flex-col" ref={boxRef}>
				{waiting ? <PlaceLoader /> : <ShownLocalNote className="w-full" comment={comment} queue={queue} />}
			</div>
		</div>
	);
}

/** A file's Comments button: toggles comment mode, with its count of open threads, here and on its published link (`slug`). */
export function LocalArtifactCommentsButton({ queueKey, slug = null }: { queueKey: string; slug?: string | null }) {
	const { t } = useTranslation();
	const localCount = useArtifactCommentsStore((state) => state.pending[queueKey]?.threads?.filter((thread) => !thread.resolvedAt).length ?? 0);
	const { openCount } = useArtifactComments(slug, { enabled: Boolean(slug) });
	const count = slug ? openCount + localCount : localCount;
	const picking = useArtifactCommentsStore((state) => state.pickingFor === queueKey);
	const setPicking = useArtifactCommentsStore((state) => state.setPicking);
	const label = t(picking ? "artifactComments.local.pickOff" : "artifactComments.local.pickOn");
	return (
		<ArtifactCommentsCountButton
			count={count}
			countTestId="local-artifact-comments-count"
			label={count > 0 ? `${label} · ${t("artifactComments.buttonCount", { n: count })}` : label}
			onToggle={() => setPicking(picking ? null : queueKey)}
			pressed={picking}
			tooltip={label}
		/>
	);
}

/** Shown after 200ms, so a place found at once does not flicker. */
function PlaceLoader() {
	const { t } = useTranslation();
	const [shown, setShown] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setShown(true), 200);
		return () => clearTimeout(timer);
	}, []);
	if (!shown) return null;
	return (
		<div className={cn(selectionToolbarClass, "w-full items-center gap-2 rounded-(--radius-overlay) p-3 text-xs text-muted-foreground")} data-artifact-comment-ui="" role="status">
			<Spinner className="size-icon-xs" />
			{t("common.loading")}
		</div>
	);
}

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, Check, ChevronDown, LoaderCircle, MessageSquare, Send, Trash2, X } from "@/components/app-icons";
import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import { formatArtifactCommentTime } from "../../../shared/artifact-comments";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { useArtifactZoomController, useArtifactZoomState } from "../../lib/artifact-zoom";
import { cn } from "../../lib/utils";
import { useArtifactCommentsStore, usePendingArtifactComments, type PendingArtifactComment } from "../../stores/artifact-comments-store";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ConfirmDialog";
import { Label } from "../ui/label";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

const HIGHLIGHT_NAME = "artifact-comment-pending";

type HighlightRegistry = { delete: (name: string) => void; set: (name: string, highlight: unknown) => void };

function highlights(): { Highlight?: new (...ranges: Range[]) => unknown; registry?: HighlightRegistry } {
	const api = globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown; CSS?: { highlights?: HighlightRegistry } };
	return { Highlight: api.Highlight, registry: api.CSS?.highlights };
}

/**
 * Where a comment is, in a few words: the start of the selected text, a line,
 * or the file. An image's place shows on the image itself, so it has none; a
 * video's is its moment. The agent still gets the place in full.
 */
export function useCommentPlaceLabel() {
	const { t } = useTranslation();
	return (place: ArtifactCommentPlace): string | null => {
		switch (place.kind) {
			case "selection":
				return `“${place.quote.length > 60 ? `${place.quote.slice(0, 60).trimEnd()}…` : place.quote}”`;
			case "line":
				return t("artifactComments.local.line", { line: place.line });
			case "media":
				return place.anchor.kind === "video" ? formatArtifactCommentTime(place.anchor.time ?? 0) : null;
			case "described":
				// As the agent got it: "at 01:23 in the video, a region near …" keeps only its moment.
				return /^at (\d+:\d{2}(?::\d{2})?) in the video/.exec(place.where)?.[1] ?? null;
			case "file":
				return t("artifactComments.local.wholeFile");
		}
	};
}

/**
 * The first range in `container` whose text reads as `quote`, ignoring
 * whitespace: the text a reader selected, found again in the page. A
 * selection's text and the page's differ only in the spaces and line breaks
 * between blocks, so those are left out of the match.
 */
export function findQuoteRange(container: HTMLElement, quote: string): Range | null {
	const wanted = quote.replace(/\s+/g, "");
	if (!wanted) return null;
	// The page's text without whitespace, and where each character came from.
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
	const start = text.indexOf(wanted);
	if (start < 0) return null;
	const first = at[start]!;
	const last = at[start + wanted.length - 1]!;
	const range = document.createRange();
	range.setStart(first.node, first.offset);
	range.setEnd(last.node, last.offset + 1);
	return range;
}

/**
 * Send to agent for a local artifact's comments, as a published thread's:
 * the file, the comments that go, and an optional note. The comments leave
 * the file's list only once the message went through; a failure keeps the
 * dialog open with the error.
 */
export function LocalSendToAgentDialog({ comments, name, numbers, onOpenChange, open, send }: {
	comments: readonly PendingArtifactComment[];
	name: string;
	/** Each comment's number on the file, as its pin shows it. */
	numbers: readonly number[];
	onOpenChange: (open: boolean) => void;
	open: boolean;
	/** Sends with the note; resolves whether it went. */
	send: (note: string) => Promise<boolean>;
}) {
	const { t } = useTranslation();
	const placeLabel = useCommentPlaceLabel();
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		if (!open) {
			setNote("");
			setError(null);
		}
	}, [open]);
	const confirm = async () => {
		setBusy(true);
		setError(null);
		const sent = await send(note);
		setBusy(false);
		if (sent) onOpenChange(false);
		else setError(t("artifactComments.sendError"));
	};
	return (
		<ConfirmDialog
			busy={busy}
			busyLabel={t("artifactComments.sending")}
			confirmDisabled={comments.length === 0}
			confirmLabel={t("artifactComments.send")}
			description={t("artifactComments.local.sendDescription", { count: comments.length })}
			error={error}
			onConfirm={() => void confirm()}
			onOpenChange={onOpenChange}
			open={open}
			title={t("artifactComments.sendToAgent")}
		>
			<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
				<dt className="text-muted-foreground">{t("artifactComments.sendFile")}</dt>
				<dd className="min-w-0 truncate font-semibold text-foreground">{name}</dd>
			</dl>
			<ol aria-label={t("artifactComments.local.listLabel")} className="board-scrollbar flex max-h-40 flex-col gap-1.5 overflow-y-auto rounded-md border border-border p-2 text-xs" data-testid="local-send-comments">
				{comments.map((comment, index) => {
					const where = placeLabel(comment.place);
					return (
						<li className="flex min-w-0 gap-2" key={comment.id}>
							<span aria-hidden="true" className="mt-px flex size-4 shrink-0 items-center justify-center rounded-full bg-logo-accent text-[9px] font-semibold text-logo-accent-foreground tabular-nums">{numbers[index] ?? index + 1}</span>
							<span className="min-w-0 flex-1">
								{where ? <span className="block truncate text-muted-foreground">{where}</span> : null}
								<span className="block whitespace-pre-wrap break-words text-foreground">{comment.feedback}</span>
							</span>
						</li>
					);
				})}
			</ol>
			<div className="flex flex-col gap-1.5">
				<Label htmlFor="local-send-note">{t("artifactComments.sendNote")}</Label>
				<textarea
					className="board-scrollbar min-h-16 w-full resize-none rounded-md border border-transparent bg-input/50 px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-60"
					disabled={busy}
					id="local-send-note"
					maxLength={1000}
					onChange={(event) => setNote(event.target.value)}
					rows={3}
					value={note}
				/>
			</div>
		</ConfirmDialog>
	);
}

/** A small icon action on a comment's first row, named by its tooltip, as a published thread's. */
function CommentAction({ children, label, onClick }: { children: ReactNode; label: string; onClick: () => void }) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button aria-label={label} onClick={onClick} size="icon-xs" type="button" variant="quiet">{children}</Button>
			</TooltipTrigger>
			<TooltipContent side="top">{label}</TooltipContent>
		</Tooltip>
	);
}

/**
 * One unsent comment, as its popover shows it beside where it is, laid out as
 * a published thread: its number and place, what it says, and the thread's
 * actions on its first row, Send to agent (with an optional note) and Remove.
 * Esc or the cross closes it.
 */
export function LocalCommentCard({ comment, name, number, onClose, onRemove, onSend }: {
	comment: PendingArtifactComment;
	/** The file's name, for Send to agent. */
	name: string;
	number: number;
	onClose: () => void;
	onRemove: () => void;
	/** Sends this comment with the note; resolves whether it went. */
	onSend: (note: string) => Promise<boolean>;
}) {
	const { t } = useTranslation();
	const placeLabel = useCommentPlaceLabel();
	const where = placeLabel(comment.place);
	const [sendOpen, setSendOpen] = useState(false);
	return (
		<div className="flex min-h-0 flex-col" data-testid="local-comment-card">
			<div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pr-1.5 pl-3">
				<span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{t("artifactComments.title")}</span>
				<Button aria-label={t("common.close")} onClick={onClose} size="icon-xs" type="button" variant="quiet">
					<X aria-hidden="true" className="size-3.5" />
				</Button>
			</div>
			<div className="board-scrollbar flex min-h-0 flex-col gap-1 overflow-y-auto px-3 py-2.5">
				<div className="flex min-h-6 min-w-0 items-center gap-2">
					<span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-full rounded-bl-sm bg-logo-accent text-[10px] font-semibold text-logo-accent-foreground tabular-nums">{number}</span>
					<span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{where ?? t("artifactComments.local.notSent")}</span>
					<CommentAction label={t("artifactComments.sendToAgent")} onClick={() => setSendOpen(true)}>
						<Send aria-hidden="true" className="size-3.5" />
					</CommentAction>
					<CommentAction label={t("artifactComments.local.remove")} onClick={onRemove}>
						<Trash2 aria-hidden="true" className="size-3.5" />
					</CommentAction>
				</div>
				<p className="whitespace-pre-wrap break-words text-sm leading-5 text-foreground">{comment.feedback}</p>
			</div>
			<LocalSendToAgentDialog
				comments={[comment]}
				name={name}
				numbers={[number]}
				onOpenChange={setSendOpen}
				open={sendOpen}
				send={async (note) => {
					const sent = await onSend(note);
					if (sent) onClose();
					return sent;
				}}
			/>
		</div>
	);
}

/** Closes the open comment popover on Esc or a press outside it. */
export function useDismissShown(cardRef: RefObject<HTMLElement | null>, open: boolean) {
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	useEffect(() => {
		if (!open) return;
		// Its Send to agent dialog is its own: Esc and presses there leave the popover open.
		const inDialog = (target: EventTarget | null) => target instanceof Element && Boolean(target.closest("[role='dialog'], [role='alertdialog']"));
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || inDialog(event.target)) return;
			event.preventDefault();
			setShown(null);
		};
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target as Element | null;
			if (cardRef.current?.contains(target) || target?.closest?.("[data-artifact-comment-ui]") || inDialog(target)) return;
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

/** The popover of the comment shown on the rendered page: under its text, or above it without room, following it as the page scrolls. */
function ShownCommentPopover({ comment, name, number, queue, range }: { comment: PendingArtifactComment; name: string; number: number; queue: ArtifactCommentQueue; range: Range }) {
	const cardRef = useRef<HTMLDivElement>(null);
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	useDismissShown(cardRef, true);
	useLayoutEffect(() => {
		const card = cardRef.current;
		if (!card) return;
		const place = () => {
			const rect = range.getBoundingClientRect();
			const below = rect.bottom + SHOWN_GAP;
			card.style.top = `${below + card.offsetHeight <= window.innerHeight - SHOWN_GAP ? below : Math.max(SHOWN_GAP, rect.top - SHOWN_GAP - card.offsetHeight)}px`;
			card.style.left = `${Math.min(Math.max(SHOWN_GAP, rect.left), window.innerWidth - card.offsetWidth - SHOWN_GAP)}px`;
		};
		place();
		document.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		return () => {
			document.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
		};
	}, [range]);
	return createPortal(
		<div
			className="fixed w-80 max-w-[calc(100vw-1rem)] overflow-hidden rounded-lg border border-(--color-border-overlay) bg-overlay text-popover-foreground shadow-(--shadow-popover) animate-popover-in"
			data-artifact-comment-ui=""
			ref={cardRef}
			style={{ left: 0, top: 0, zIndex: "calc(var(--z-overlay) + 1)" }}
		>
			<LocalCommentCard
				comment={comment}
				name={name}
				number={number}
				onClose={() => setShown(null)}
				onRemove={() => {
					queue.remove(comment.id);
					setShown(null);
				}}
				onSend={(note) => queue.sendOne(comment.id, note)}
			/>
		</div>,
		document.body,
	);
}

/**
 * Unsent comments on selected text, shown in the rendered file: the text keeps
 * a light tint and a numbered pin sits in the right margin beside it, until
 * the comment is sent or removed.
 */
export function LocalArtifactCommentMarks({ containerRef, name, queue }: { containerRef: RefObject<HTMLElement | null>; name: string; queue: ArtifactCommentQueue }) {
	const queueKey = queue.key;
	const comments = usePendingArtifactComments(queueKey);
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === queueKey ? state.shown.id : null));
	const [pins, setPins] = useState<{ id: string; number: number; top: number }[]>([]);
	// Each pinned comment's text in the page, for its popover.
	const [found, setFound] = useState<Map<string, Range>>(() => new Map());
	useLayoutEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		const quoted = comments.map((comment, index) => ({ comment, number: index + 1 })).filter(({ comment }) => comment.place.kind === "selection");
		const { Highlight, registry } = highlights();
		let frame = 0;
		const place = () => {
			const found = quoted.flatMap(({ comment, number }) => {
				const range = comment.place.kind === "selection" ? findQuoteRange(container, comment.place.quote) : null;
				return range ? [{ id: comment.id, number, range }] : [];
			});
			if (Highlight && registry) {
				if (found.length > 0) registry.set(HIGHLIGHT_NAME, new Highlight(...found.map(({ range }) => range)));
				else registry.delete(HIGHLIGHT_NAME);
			}
			const box = container.getBoundingClientRect();
			setPins(found.map(({ id, number, range }) => ({ id, number, top: range.getBoundingClientRect().top - box.top + container.scrollTop })));
			setFound(new Map(found.map(({ id, range }) => [id, range])));
		};
		const later = () => {
			window.cancelAnimationFrame(frame);
			frame = window.requestAnimationFrame(place);
		};
		place();
		// The page renders after its text arrives, and reflows as the pane resizes.
		const mutations = typeof MutationObserver === "undefined" ? null : new MutationObserver(later);
		mutations?.observe(container, { childList: true, subtree: true, characterData: true });
		const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
		resize?.observe(container);
		return () => {
			window.cancelAnimationFrame(frame);
			mutations?.disconnect();
			resize?.disconnect();
			highlights().registry?.delete(HIGHLIGHT_NAME);
		};
	}, [comments, containerRef]);
	const container = containerRef.current;
	const shownIndex = shownId ? comments.findIndex((comment) => comment.id === shownId) : -1;
	const shownRange = shownId ? found.get(shownId) : undefined;
	const popover = shownIndex >= 0 && shownRange ? <ShownCommentPopover comment={comments[shownIndex]!} name={name} number={shownIndex + 1} queue={queue} range={shownRange} /> : null;
	if (!container || pins.length === 0) return popover;
	return createPortal(
		<div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-0" data-artifact-comment-ui="">
			{pins.map((pin) => (
				<Pressable
					className="pointer-events-auto absolute right-2 flex size-5 items-center justify-center rounded-full rounded-bl-sm bg-logo-accent text-[10px] font-semibold text-logo-accent-foreground tabular-nums"
					key={pin.id}
					onClick={() => setShown({ key: queueKey, id: pin.id })}
					style={{ top: pin.top }}
					tabIndex={-1}
				>
					{pin.number}
				</Pressable>
			))}
			{popover}
		</div>,
		container,
	);
}

/** Asks the artifact viewer to leave full screen, so the chat beside it shows. */
export const ARTIFACT_VIEW_IN_CHAT_EVENT = "ao:artifact-view-in-chat";

/**
 * Brings the chat's newest sent-comments line into view: the artifact viewer
 * leaves full screen first, then the chat scrolls to the line.
 */
export function viewSentCommentsInChat(): void {
	window.dispatchEvent(new Event(ARTIFACT_VIEW_IN_CHAT_EVENT));
	window.requestAnimationFrame(() => {
		const lines = document.querySelectorAll<HTMLElement>(".chat-scroll-viewport [data-testid='artifact-comments-line']");
		lines[lines.length - 1]?.scrollIntoView({ behavior: "smooth", block: "center" });
	});
}

type OffScreen = "above" | "below";

/** For each comment on selected text out of the container's view, which way it is. */
function offScreenComments(container: HTMLElement | null | undefined, comments: readonly PendingArtifactComment[]): Record<string, OffScreen> {
	if (!container) return {};
	const box = container.getBoundingClientRect();
	const result: Record<string, OffScreen> = {};
	for (const comment of comments) {
		if (comment.place.kind !== "selection") continue;
		const rect = findQuoteRange(container, comment.place.quote)?.getBoundingClientRect();
		if (!rect) continue;
		if (rect.bottom < box.top) result[comment.id] = "above";
		else if (rect.top > box.bottom) result[comment.id] = "below";
	}
	return result;
}

/**
 * The artifact's unsent comments, floating at the bottom of its view: how many
 * there are, a list to look over (and remove from), and one button that sends
 * them all to the agent as one message. Hidden while there are none.
 */
export function LocalArtifactCommentsBar({ containerRef, name, queue }: { containerRef?: RefObject<HTMLElement | null>; name: string; queue: ArtifactCommentQueue }) {
	const { t } = useTranslation();
	const placeLabel = useCommentPlaceLabel();
	const { comments, error, key, remove, sendAll, sentCount, status } = queue;
	const open = useArtifactCommentsStore((state) => state.reviewOpenFor === key);
	const setReviewOpen = useArtifactCommentsStore((state) => state.setReviewOpen);
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	const count = comments.length;
	// The viewer's zoom controls float at the bottom centre too; the bar sits above them while the file can zoom.
	const { available: zoomable } = useArtifactZoomState(useArtifactZoomController());
	// Send to agent asks first, as a published thread's does, with an optional note.
	const [sendOpen, setSendOpen] = useState(false);
	useEffect(() => {
		if (count === 0 && open) setReviewOpen(null);
	}, [count, open, setReviewOpen]);
	// Which listed comments are scrolled out of view, worked out as the list opens and as the file scrolls.
	const [offScreen, setOffScreen] = useState<Record<string, OffScreen>>({});
	useEffect(() => {
		const container = containerRef?.current;
		if (!open || !container) return;
		let frame = 0;
		const measure = () => setOffScreen(offScreenComments(container, comments));
		const later = () => {
			window.cancelAnimationFrame(frame);
			frame = window.requestAnimationFrame(measure);
		};
		measure();
		container.addEventListener("scroll", later, { passive: true });
		return () => {
			window.cancelAnimationFrame(frame);
			container.removeEventListener("scroll", later);
		};
	}, [comments, containerRef, open]);
	const sending = status === "sending";
	if (count === 0 && status !== "sent" && status !== "error") return null;
	// A comment in the list opens its popover where it is, as a published comment's does.
	const show = (comment: PendingArtifactComment) => {
		setReviewOpen(null);
		scrollTo(comment);
		setShown({ key, id: comment.id });
	};
	const scrollTo = (comment: PendingArtifactComment) => {
		const container = containerRef?.current;
		if (!container || comment.place.kind !== "selection") return;
		const range = findQuoteRange(container, comment.place.quote);
		if (!range) return;
		const box = container.getBoundingClientRect();
		container.scrollTo({ top: Math.max(0, range.getBoundingClientRect().top - box.top + container.scrollTop - container.clientHeight / 3), behavior: "smooth" });
	};
	return (
		<div className={cn("pointer-events-none absolute inset-x-0 z-10 flex justify-center px-3", zoomable ? "bottom-14" : "bottom-4")} data-artifact-comment-ui="" data-testid="artifact-comments-bar">
			<Popover open={open && count > 0} onOpenChange={(next) => setReviewOpen(next ? key : null)}>
				<PopoverAnchor asChild>
					<div className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-lg border border-(--color-border-overlay) bg-overlay py-1 pl-3 pr-1 text-sm shadow-(--shadow-popover)" role="toolbar" aria-label={t("artifactComments.local.barLabel")}>
						{status === "sent" && count === 0 ? (
							<span className="flex min-w-0 items-center gap-1.5 py-1 pr-2 text-muted-foreground" role="status">
								<Check aria-hidden="true" className="size-icon-sm shrink-0 text-success" />
								<span className="truncate">{t("artifactComments.local.sentCount", { count: sentCount })}</span>
								<span aria-hidden="true" className="text-muted-foreground/50">·</span>
								<Pressable className="shrink-0 font-medium text-foreground hover:underline" onClick={viewSentCommentsInChat}>
									{t("artifactComments.local.viewInChat")}
								</Pressable>
							</span>
						) : (
							<>
								<span className="min-w-0 truncate" role="status">
									{status === "error" ? <span className="text-error">{error}</span> : (
										<>
											<span className="font-medium text-foreground">{t("artifactComments.local.count", { count })}</span>{" "}
											<span className="text-muted-foreground">{t("artifactComments.local.onThisFile")}</span>
										</>
									)}
								</span>
								{count > 0 ? (
									<Button aria-expanded={open} className="px-2" onClick={() => setReviewOpen(open ? null : key)} size="sm" type="button" variant="quiet">
										{t("artifactComments.local.review")}
										<ChevronDown aria-hidden="true" className={cn("size-3.5 transition-transform duration-150 motion-reduce:transition-none", open && "rotate-180")} />
									</Button>
								) : null}
								<Button className="px-2.5" disabled={sending || count === 0} onClick={() => setSendOpen(true)} size="sm" type="button" variant="primary">
									{sending ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : null}
									{status === "error" ? t("artifactComments.local.retry") : t("artifactComments.local.send")}
								</Button>
							</>
						)}
					</div>
				</PopoverAnchor>
				<PopoverContent align="center" className="w-[min(24rem,calc(100vw-2rem))] p-1" side="top" data-artifact-comment-ui="">
					<ol className="board-scrollbar flex max-h-[min(20rem,50vh)] flex-col overflow-y-auto" aria-label={t("artifactComments.local.listLabel")}>
						{comments.map((comment, index) => (
							<li className="group/comment relative flex min-w-0 gap-2.5 rounded-md px-2 py-1.5 hover:bg-interactive-hover" key={comment.id}>
								<span aria-hidden="true" className="mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-full bg-logo-accent text-[10px] font-semibold text-logo-accent-foreground tabular-nums">{index + 1}</span>
								<Pressable className="min-w-0 flex-1 text-left" onClick={() => show(comment)}>
									<span className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
										<span className="min-w-0 flex-1 truncate">{placeLabel(comment.place) ?? ""}</span>
										{offScreen[comment.id] ? (
											<span className="flex shrink-0 items-center gap-0.5 text-passive">
												{offScreen[comment.id] === "above" ? <ArrowUp aria-hidden="true" className="size-3" /> : <ArrowDown aria-hidden="true" className="size-3" />}
												{t(offScreen[comment.id] === "above" ? "artifactComments.local.above" : "artifactComments.local.below")}
											</span>
										) : null}
									</span>
									<span className="block whitespace-pre-wrap break-words text-xs text-foreground">{comment.feedback}</span>
								</Pressable>
								<Tooltip>
									<TooltipTrigger asChild>
										<Button aria-label={t("artifactComments.local.remove")} className="shrink-0 opacity-0 group-hover/comment:opacity-100 focus-visible:opacity-100" onClick={() => remove(comment.id)} size="icon-xs" type="button" variant="quiet">
											<X aria-hidden="true" className="size-3" />
										</Button>
									</TooltipTrigger>
									<TooltipContent side="left">{t("artifactComments.local.remove")}</TooltipContent>
								</Tooltip>
							</li>
						))}
					</ol>
				</PopoverContent>
			</Popover>
			<LocalSendToAgentDialog
				comments={comments}
				name={name}
				numbers={comments.map((_, index) => index + 1)}
				onOpenChange={setSendOpen}
				open={sendOpen}
				send={(note) => sendAll(note)}
			/>
		</div>
	);
}

/**
 * The viewer header's Comments button for a file that is not published, with
 * its unsent comments' count. On a page (markdown, HTML, text) it turns
 * comment mode on and off, where a click picks the part to comment on; on an
 * image or video, which take comments anyway, it opens their list. The
 * published file's own button (ArtifactCommentsButton) shows once it is shared.
 */
export function LocalArtifactCommentsButton({ pickable = true, queueKey }: { pickable?: boolean; queueKey: string }) {
	const { t } = useTranslation();
	const count = usePendingArtifactComments(queueKey).length;
	const reviewing = useArtifactCommentsStore((state) => state.reviewOpenFor === queueKey);
	const picking = useArtifactCommentsStore((state) => state.pickingFor === queueKey);
	const setReviewOpen = useArtifactCommentsStore((state) => state.setReviewOpen);
	const setPicking = useArtifactCommentsStore((state) => state.setPicking);
	const pressed = pickable ? picking : reviewing;
	const label = pickable
		? t(picking ? "artifactComments.local.pickOff" : "artifactComments.local.pickOn")
		: count > 0 ? t("artifactComments.local.buttonCount", { count }) : t("artifactComments.local.buttonEmpty");
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					aria-label={count > 0 ? `${label} · ${t("artifactComments.local.buttonCount", { count })}` : label}
					aria-pressed={pressed}
					className={cn("relative", pressed && "bg-(--color-accent-weak) text-foreground")}
					onClick={() => {
						if (pickable) setPicking(picking ? null : queueKey);
						else if (count > 0) setReviewOpen(reviewing ? null : queueKey);
					}}
					size="icon-sm"
					type="button"
					variant="quiet"
				>
					<MessageSquare aria-hidden="true" className="size-icon-sm" />
					{count > 0 ? (
						<span
							aria-hidden="true"
							className="pointer-events-none absolute -top-0.5 -right-0.5 min-w-3.5 rounded-full bg-logo-accent px-1 text-center text-[10px] leading-3.5 font-medium text-logo-accent-foreground tabular-nums"
							data-testid="local-artifact-comments-count"
						>
							{count}
						</span>
					) : null}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{label}</TooltipContent>
		</Tooltip>
	);
}

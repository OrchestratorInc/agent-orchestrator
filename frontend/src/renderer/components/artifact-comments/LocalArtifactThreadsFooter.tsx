import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ChevronUp, MessageSquare, RotateCcw, Send } from "@/components/app-icons";
import { sendOutcomeKey, type ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { sendErrorMessage } from "./ArtifactChatDock";
import { cn } from "../../lib/utils";
import { deliveredThreads, noteThreadId, threadNoteText, useArtifactCommentsStore, type LocalArtifactThread } from "../../stores/artifact-comments-store";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { useArtifactBar } from "./artifact-bar";
import { registerOpenThreadList } from "./ArtifactNoteBox";
import { useCarryingThreads } from "./carry-local-threads";
import { useCommentPlaceLabel } from "./comment-place-label";

const SENT_SHOWN_MS = 2500;
const NO_IDS: readonly string[] = [];
const PANEL = "rounded-lg border border-(--color-border-overlay) bg-overlay text-popover-foreground shadow-(--shadow-popover)";

/** Send N in chat sends pending open threads on this file to the session's agent now. */
export function LocalArtifactThreadsFooter({ queue }: { queue: ArtifactCommentQueue }) {
	const { t } = useTranslation();
	const { canSend, key, published, publishedWithoutComments, send, setResolved, threads } = queue;
	const placeLabel = useCommentPlaceLabel();
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	const outdated = useArtifactCommentsStore((state) => state.outdated[key] ?? NO_IDS);
	// The viewer's bar at the bottom (its zoom controls) takes the threads' controls; without one they draw their own.
	const bar = useArtifactBar();
	const keptHere = published?.keptHere ?? 0;
	const shownInBar = threads.length > 0;
	const setBarThreads = bar?.setThreads;
	useEffect(() => {
		if (!setBarThreads) return;
		setBarThreads(shownInBar);
		return () => setBarThreads(false);
	}, [setBarThreads, shownInBar]);
	const [open, setOpen] = useState(false);
	const [error, setError] = useState("");
	const rootRef = useRef<HTMLSpanElement>(null);
	const endRef = useRef<HTMLSpanElement>(null);
	// A thread's card opens where the list and its error are: only one of them shows.
	useEffect(() => {
		if (!shownId) return;
		setOpen(false);
		setError("");
	}, [shownId]);
	// The list closes on a press outside the pill and its list, and on Esc once no thread is open.
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target instanceof Element ? event.target : null;
			if (rootRef.current?.contains(target) || endRef.current?.contains(target) || target?.closest("[role='menu'], [role='alertdialog']")) return;
			setOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
			if (useArtifactCommentsStore.getState().shown?.key === key) return;
			if (event.target instanceof Element && event.target.closest("[role='menu'], [data-artifact-note-box]")) return;
			event.preventDefault();
			event.stopPropagation();
			setOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown, true);
			document.removeEventListener("keydown", onKeyDown, true);
		};
	}, [key, open]);
	// A surface that takes Escape first (a dialog) closes the list before itself.
	useEffect(() => {
		if (!open) return;
		return registerOpenThreadList({ element: () => rootRef.current, close: () => setOpen(false) });
	}, [open]);
	const [showResolved, setShowResolved] = useState(false);
	// A chat note on a resolved thread opens the list at it.
	const listed = useArtifactCommentsStore((state) => (state.listed?.key === key ? state.listed.id : null));
	const [markedId, setMarkedId] = useState<string | null>(null);
	useEffect(() => {
		if (!listed) return;
		setShown(null);
		setOpen(true);
		setShowResolved(true);
		setMarkedId(listed);
		useArtifactCommentsStore.getState().setListed(null);
	}, [listed, setShown]);
	useEffect(() => {
		if (!open) setMarkedId(null);
		else if (markedId) rootRef.current?.querySelector("[data-marked-thread]")?.scrollIntoView?.({ block: "nearest" });
	}, [markedId, open]);
	const openThreads = useMemo(() => threads.filter((thread) => !thread.resolvedAt), [threads]);
	const queued = useArtifactCommentsStore((state) => state.pending[key]?.comments);
	const queuedIds = new Set(queued?.map(noteThreadId));
	const pending = openThreads.filter((thread) => queuedIds.has(thread.id) || deliveredThreads.get(thread.id) !== threadNoteText(thread));
	const resolved = useMemo(() => threads.filter((thread) => thread.resolvedAt), [threads]);
	const [status, setStatus] = useState<"idle" | "sending" | "sent">("idle");
	useEffect(() => {
		if (status !== "sent") return;
		const timer = setTimeout(() => setStatus("idle"), SENT_SHOWN_MS);
		return () => clearTimeout(timer);
	}, [status]);
	const [moving, setMoving] = useState(false);
	const carrying = useCarryingThreads(key);
	if (!shownInBar) return null;
	const moveHere = async () => {
		if (!published || moving || carrying) return;
		setMoving(true);
		setError("");
		const { failed, partial } = await published.moveHere().catch(() => ({ failed: keptHere, partial: 0 }));
		setMoving(false);
		setError([
			...(failed > partial ? [t("artifacts.share.keepThreadsFailed", { count: failed - partial })] : []),
			...(partial > 0 ? [t("artifacts.share.keepThreadsPartly", { count: partial })] : []),
		].join(" "));
	};
	const sendAll = async () => {
		if (status === "sending" || !canSend || pending.length === 0) return;
		setError("");
		setStatus("sending");
		try {
			const outcome = await send(pending.map((thread) => thread.id));
			if (outcome === "sent") setStatus("sent");
			else {
				setError(t(sendOutcomeKey(outcome)));
				setStatus("idle");
			}
		} catch (sendError) {
			setError(sendErrorMessage(sendError, t));
			setStatus("idle");
		}
	};
	const row = (thread: LocalArtifactThread, number: number | null) => {
		const first = thread.comments[0];
		const where = thread.place.kind === "selection" ? `“${thread.place.quote}”` : placeLabel(thread.place);
		const replies = thread.comments.length - 1;
		const stale = number !== null && outdated.includes(thread.id);
		const onlyHere = publishedWithoutComments || Boolean(published?.onlyHere.has(thread.id));
		const body = (
			<>
				<span className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded-full rounded-bl-none text-caption font-medium tabular-nums", thread.id === shownId ? "bg-logo-accent text-logo-accent-foreground" : "bg-primary text-primary-foreground", (number === null || stale) && "bg-interactive-active text-muted-foreground")}>
					{number ?? <Check aria-hidden="true" className="size-icon-xs" />}
				</span>
				<span className="flex min-w-0 flex-1 flex-col">
					{where || onlyHere ? (
						<span className="flex min-w-0 items-center gap-1.5">
							{where ? <span className={cn("truncate text-xs text-muted-foreground", stale && "line-through")}>{where}</span> : null}
							{stale ? <Badge className="shrink-0" title={t("artifactComments.local.outdatedHint")} variant="warning">{t("artifactComments.local.outdated")}</Badge> : null}
							{onlyHere ? <Badge className="shrink-0">{t("artifactComments.local.onlyHere")}</Badge> : null}
						</span>
					) : null}
					<span className={cn("truncate text-sm", number === null ? "text-muted-foreground" : "text-foreground")}>
						{first?.body || <span className="text-muted-foreground">{t("artifactComments.local.pointComment")}</span>}
						{replies > 0 ? <span className="text-muted-foreground"> · {t("artifactComments.replies", { count: replies })}</span> : null}
					</span>
				</span>
			</>
		);
		if (number === null) {
			return (
				<div className={cn("flex min-h-9 items-center gap-2.5 rounded-md px-2 py-1", thread.id === markedId && "bg-interactive-active")} data-marked-thread={thread.id === markedId ? "" : undefined} key={thread.id}>
					{body}
					<Tooltip>
						<TooltipTrigger asChild>
							<Button aria-label={t("artifactComments.reopen")} onClick={() => setResolved(thread.id, false)} size="icon-xs" type="button" variant="quiet">
								<RotateCcw aria-hidden="true" className="size-icon-sm" />
							</Button>
						</TooltipTrigger>
						<TooltipContent side="top">{t("artifactComments.reopen")}</TooltipContent>
					</Tooltip>
				</div>
			);
		}
		return (
			<Pressable
				aria-pressed={thread.id === shownId}
				className="flex min-h-9 w-full items-center gap-2.5 rounded-md px-2 py-1 text-left outline-none hover:bg-interactive-hover focus-visible:ring-1 focus-visible:ring-ring aria-pressed:bg-interactive-active"
				key={thread.id}
				onClick={() => setShown({ key, id: thread.id })}
				type="button"
			>
				{body}
			</Pressable>
		);
	};
	const controls = (
		// The threads toggle, with what opens above it: the list and an error. Send in chat follows the zoom controls.
		<span aria-label={t("artifactComments.local.footerLabel")} className="contents" data-artifact-comment-ui="" data-artifact-threads-footer="" data-testid="local-threads-footer" ref={rootRef} role="region">
			{open ? (
				<div className={cn(PANEL, "absolute bottom-full left-1/2 mb-2 flex max-h-72 w-80 max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col overflow-hidden animate-popover-in")}>
					<div className="flex items-center gap-2 px-3 pt-2 pb-1">
						<span className="text-xs font-medium text-foreground">{t("artifactComments.local.openThreads")}</span>
						<span className="flex-1" />
						{resolved.length > 0 ? (
							<Button aria-pressed={showResolved} onClick={() => setShowResolved((shown) => !shown)} size="xs" type="button" variant="quiet">
								{t("artifactComments.local.showResolved", { count: resolved.length })}
							</Button>
						) : null}
					</div>
					<div className="board-scrollbar flex min-h-0 flex-col overflow-y-auto px-1 pb-1.5">
						{openThreads.length === 0 ? <p className="px-2 py-2 text-xs text-muted-foreground">{t("artifactComments.local.noThreads")}</p> : null}
						{openThreads.map((thread, index) => row(thread, index + 1))}
						{showResolved ? resolved.map((thread) => row(thread, null)) : null}
					</div>
					{/* Puts the open threads marked as only on this computer on the link. */}
					{keptHere > 0 ? (
						<div className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-1.5" data-testid="threads-kept-here">
							<span className="flex min-w-0 flex-1 flex-col text-xs text-muted-foreground">
								<span>{t("artifacts.share.moveThreadsHint", { count: keptHere })}</span>
								<span>{t("artifacts.share.moveThreadsWarning")}</span>
							</span>
							<Button loading={moving || carrying} onClick={() => void moveHere()} size="xs" type="button" variant="secondary">{t("artifacts.share.moveThreads")}</Button>
						</div>
					) : null}
					{error ? <p className="shrink-0 border-t border-border px-3 py-1.5 text-xs text-error" role="alert">{error}</p> : null}
				</div>
			) : null}
			{error && !open ? <p className={cn(PANEL, "absolute bottom-full left-1/2 mb-2 w-max max-w-80 -translate-x-1/2 px-2.5 py-1.5 text-xs text-error")} role="alert">{error}</p> : null}
			<Button aria-expanded={open} aria-label={t("artifactComments.local.review")} onClick={() => { if (!open) setShown(null); setOpen(!open); }} size="xs" type="button" variant="quiet">
				<MessageSquare aria-hidden="true" className="size-icon-sm" />
				{t("artifactComments.local.footerThreads", { count: openThreads.length })}
				{open ? <ChevronDown aria-hidden="true" className="size-icon-sm" /> : <ChevronUp aria-hidden="true" className="size-icon-sm" />}
			</Button>
		</span>
	);
	const sending = (
		<span className="contents" data-artifact-comment-ui="" data-artifact-threads-footer="" ref={endRef}>
			{pending.length > 0 || status === "sent" ? <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border" /> : null}
			<span aria-live="polite" className="contents" role="status">
				{status === "sent" && pending.length === 0 ? (
					<span className="flex items-center gap-1.5 px-2 text-xs text-muted-foreground">
						<Check aria-hidden="true" className="size-icon-sm text-success" />
						{t("browser.sent")}
					</span>
				) : null}
			</span>
			{pending.length > 0 ? (
				<Button disabled={!canSend} loading={status === "sending"} onClick={() => void sendAll()} size="xs" type="button" variant="secondary">
					<Send aria-hidden="true" className="size-icon-sm" />
					{t("artifactComments.local.sendAllInChat", { count: pending.length })}
				</Button>
			) : null}
		</span>
	);
	if (bar) {
		return (
			<>
				{bar.start ? createPortal(controls, bar.start) : null}
				{bar.end ? createPortal(sending, bar.end) : null}
			</>
		);
	}
	return (
		<div className="relative h-0 shrink-0">
			<div className={cn(PANEL, "absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-px p-0.5")}>
				{controls}
				{sending}
			</div>
		</div>
	);
}

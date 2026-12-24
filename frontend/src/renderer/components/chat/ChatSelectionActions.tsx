import { isMacPlatform } from "../../lib/platform";
import { matchesAppShortcut } from "../../../shared/shortcuts";
import { useKeybindingsStore } from "../../stores/keybindings-store";
import { isDialogOrMenuOpen } from "../../lib/dom-selectors";
import { useLatestCallback } from "../../hooks/useStable";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useChatSelectionPosition, type ChatSelectionFrame } from "../../hooks/useChatSelectionPosition";
import { apiErrorMessage } from "../../lib/api-client";
import { useChatDraftTranslation } from "../../lib/chat-draft-messages";
import {
	selectionRangesEqual,
	selectionToolbarClass,
} from "../../lib/selection-toolbar";
import { cn } from "../../lib/utils";
import { CornerDownLeft, CornerDownRight, MessageSquare, Trash2, WandSparkles } from "@/components/app-icons";
import { CommentMarkersContext, commentDraftForSelection } from "./AsideMarker";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger, useShortcutKeys } from "../ui/tooltip";
import { shortcutKeysDescription } from "../ShortcutKeys";
import type { ChatDraftExcerptReference } from "../../lib/chat-drafts";

export const ANNOTATION_COMMENT_MAX_LENGTH = 1000;
const DRAFT_HIGHLIGHT = "chat-annotation-draft";
const EDITABLE_TARGET = 'input, textarea, select, [contenteditable], [role="textbox"], .xterm, webview, [data-browser-view]';

type HighlightApi = { Highlight?: new (...ranges: Range[]) => unknown; CSS?: { highlights?: Map<string, unknown> } };

/** Geometry state stays here: scrolling must not render the conversation. */
export function ChatSelectionActions({
	selection,
	viewportRef,
	onInvalid,
	onAdd,
	onSide,
	checkingSide,
	onRemove,
	commentRef,
	canAskAgent = true,
	onHeldChange,
}: {
	selection: { excerpt: ChatDraftExcerptReference; range: Range; frame?: ChatSelectionFrame };
	viewportRef: RefObject<HTMLDivElement | null>;
	onInvalid: () => void;
	onAdd: (comment: string) => void | Promise<void>;
	onSide?: (excerpt: ChatDraftExcerptReference) => void | Promise<void>;
	checkingSide?: boolean;
	onRemove?: () => void | Promise<void>;
	commentRef?: MutableRefObject<string>;
	/**
	 * Whether this person can prompt the agent. Someone who can't (a viewer, a
	 * guest without prompt rights) is offered no way to ask it: only Comment.
	 */
	canAskAgent?: boolean;
	/**
	 * Told whether the box holds a note the person would lose: unsaved text on a
	 * new quote, or a change to an existing one. The workspace keeps the source
	 * row mounted while it does, so scrolling away cannot discard the note.
	 */
	onHeldChange?: (held: boolean) => void;
}) {
	const { t } = useTranslation();
	const translateDraft = useChatDraftTranslation();
	const editing = Boolean(onRemove);
	// The tooltip draws the keys for the eye only; this names them for screen readers.
	const addKeys = useShortcutKeys(editing ? undefined : "add-selection-to-chat");
	// In a shared Cloud session with comments, a passage of one message can
	// start a comment for people; the box below then asks the agent.
	const commentMarkers = useContext(CommentMarkersContext);
	const commentDraft = useMemo(
		() => (commentMarkers?.canComment && !editing ? commentDraftForSelection(selection.range) : undefined),
		[commentMarkers?.canComment, editing, selection.range],
	);
	// With comments, the toolbar asks which the person means: a comment for
	// people, or the agent. Nothing reaches the agent until they choose "Ask
	// the agent"; until then typing starts a comment (the agent's box and its
	// add button are not there to type into).
	const [askingAgent, setAskingAgent] = useState(false);
	const choosing = Boolean(commentDraft) && !askingAgent;
	// The agent's box: chosen with Ask the agent, or the only action without comments.
	const agentBox = canAskAgent && !choosing;
	const choosingRef = useRef(choosing);
	choosingRef.current = choosing;
	const startComment = useLatestCallback((initialText?: string) => {
		if (!commentDraft) return;
		commentMarkers?.startComment(initialText ? { ...commentDraft, initialText } : commentDraft);
		onInvalid();
		window.getSelection()?.removeAllRanges();
	});
	const buttonRef = useRef<HTMLDivElement>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const [comment, setComment] = useState(selection.excerpt.comment ?? "");
	const [pinned, setPinned] = useState(editing);
	const position = useChatSelectionPosition(
		selection.range,
		viewportRef,
		buttonRef,
		onInvalid,
		pinned,
		selection.frame,
	);
	const locked = useRef(false);
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	useEffect(() => {
		if (commentRef) commentRef.current = comment;
	}, [comment, commentRef]);
	useEffect(() => () => {
		if (commentRef) commentRef.current = "";
	}, [commentRef]);
	useLayoutEffect(() => {
		const api = globalThis as unknown as HighlightApi;
		const registry = api.CSS?.highlights;
		if (!pinned || !registry || !api.Highlight || selection.frame) return;
		const highlight = new api.Highlight(selection.range);
		registry.set(DRAFT_HIGHLIGHT, highlight);
		return () => {
			if (registry.get(DRAFT_HIGHLIGHT) === highlight) registry.delete(DRAFT_HIGHLIGHT);
		};
	}, [pinned, selection.range, selection.frame]);
	const savedComment = (selection.excerpt.comment ?? "").trim();
	const held = agentBox && (editing ? comment.trim() !== savedComment : comment.trim() !== "");
	const reportHeld = useLatestCallback((value: boolean) => onHeldChange?.(value));
	useEffect(() => { reportHeld(held); }, [held, reportHeld]);
	useEffect(() => () => reportHeld(false), [reportHeld]);
	const heldRef = useRef(held);
	heldRef.current = held;
	const shown = useRef(false);
	const chose = useRef(false);
	useEffect(() => {
		if (position && !position.visible) {
			// Hidden while its source is off screen: let go of focus, so typing
			// never goes into a box the person cannot see.
			if (textareaRef.current && document.activeElement === textareaRef.current) textareaRef.current.blur();
			return;
		}
		if (!position?.visible) return;
		const first = !shown.current;
		shown.current = true;
		// Choosing "Ask the agent" is a request for the box: it takes focus once.
		const justChose = askingAgent && !chose.current;
		chose.current = askingAgent;
		const textarea = textareaRef.current;
		if (!textarea) return;
		// An editor opened from a marker takes focus when it first shows. After
		// that (its source left the screen and came back, the box lost focus on
		// the way) it takes focus back only when no other field has it, so the
		// person's typing never jumps into the note.
		const active = document.activeElement;
		const free = !active || active === document.body || Boolean(buttonRef.current?.contains(active));
		if ((editing && first) || justChose || ((editing || askingAgent || heldRef.current) && free))
			textarea.focus({ preventScroll: true });
	}, [askingAgent, editing, position?.visible]);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const run = useLatestCallback(async (action: () => void | Promise<void>, dismiss = false) => {
		if (locked.current) return;
		locked.current = true;
		setPending(true);
		setError(undefined);
		try {
			await action();
			if (!dismiss || !alive.current) return;
			onInvalid();
			const current = window.getSelection();
			const range = current?.rangeCount ? current.getRangeAt(0) : undefined;
			if (selectionRangesEqual(range, selection.range))
				current?.removeAllRanges();
		} catch (failure) {
			if (alive.current) setError(apiErrorMessage(failure));
		} finally {
			locked.current = false;
			if (alive.current) setPending(false);
		}
	});
	const activate = useLatestCallback((side: boolean) => {
		if (side) {
			if (!onSide || checkingSide) return;
			const note = comment.trim();
			return run(() => onSide(note ? { ...selection.excerpt, comment: note } : selection.excerpt), true);
		}
		return run(() => onAdd(comment.trim()));
	});
	useEffect(() => {
		if (!position?.visible) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || isDialogOrMenuOpen()) return;
			const shortcut = matchesAppShortcut("add-selection-to-chat", {
				key: event.key, code: event.code, ctrl: event.ctrlKey,
				meta: event.metaKey, shift: event.shiftKey, alt: event.altKey,
			}, isMacPlatform(), useKeybindingsStore.getState().overrides);
			const typing = event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey;
			if (!shortcut && !typing) return;
			// Someone who can't prompt the agent has nothing to add to it.
			if (shortcut && !canAskAgent) return;
			const toolbar = buttonRef.current;
			const origin = event.composedPath()[0];
			const target =
				origin instanceof Element ? origin : document.activeElement;
			if (!toolbar || target?.closest(EDITABLE_TARGET)) return;
			if (
				target &&
				target !== document.body &&
				target !== document.documentElement &&
				!viewportRef.current?.contains(target) &&
				!toolbar.contains(target)
			)
				return;
			const native = window.getSelection();
			const saved = selection.range;
			if (
				!native?.rangeCount ||
				native.isCollapsed ||
				!saved.startContainer.isConnected ||
				!saved.endContainer.isConnected ||
				!viewportRef.current?.contains(saved.startContainer) ||
				!selectionRangesEqual(native.getRangeAt(0), saved)
			)
				return;
			if (typing && !shortcut) {
				if (choosingRef.current) {
					// Typing on a passage writes a comment for people, never the
					// agent: the comment starts with the key just pressed.
					event.preventDefault();
					event.stopPropagation();
					startComment(event.key);
					return;
				}
				if (canAskAgent) textareaRef.current?.focus({ preventScroll: true });
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			if (!event.repeat) void activate(false);
		};
		document.addEventListener("keydown", onKeyDown, true);
		return () => document.removeEventListener("keydown", onKeyDown, true);
	}, [position?.visible, selection, viewportRef, activate, startComment, canAskAgent]);

	const addLabel = editing ? t("chat.annotation.save") : t("sideChat.addToChat");
	// Nothing to offer: no comments here, and no agent this person can prompt.
	if (!commentDraft && !canAskAgent) return null;
	const commentButton = (
		<Button
			type="button"
			variant="quiet"
			size="sm"
			className="shrink-0"
			disabled={pending}
			data-selection-comment=""
			onClick={() => startComment()}
		>
			<MessageSquare aria-hidden="true" className="size-icon-sm" />
			{t("comment.action")}
		</Button>
	);
	return (
		<TooltipProvider>
			<div
				ref={buttonRef}
				data-chat-selection-actions=""
				className={cn(selectionToolbarClass, "absolute max-w-[calc(100%-1rem)]", agentBox ? "w-97.5 flex-col flex-nowrap gap-3 rounded-(--radius-overlay) p-3" : "w-auto items-end gap-1 rounded-xl p-1", !position?.visible && "invisible")}
				style={{ left: position?.left ?? 0, top: position?.top ?? 0 }}
				onMouseDown={(event) => {
					if (event.target !== textareaRef.current) event.preventDefault();
				}}
			>
				{commentDraft && !agentBox ? commentButton : null}
				{choosing && canAskAgent ? (
					<Button
						type="button"
						variant="quiet"
						size="sm"
						className="shrink-0 self-center"
						disabled={pending}
						data-selection-ask-agent=""
						onClick={() => setAskingAgent(true)}
					>
						<WandSparkles aria-hidden="true" className="size-icon-sm" />
						{t("comment.askAgent")}
					</Button>
				) : null}
				{!agentBox ? null : <>
					<blockquote className="line-clamp-3 border-l-2 border-border-strong pl-2.5 text-xs leading-5 break-words text-muted-foreground">{selection.excerpt.text}</blockquote>
					<div className="flex items-end gap-2">
						<textarea
							ref={textareaRef}
							rows={1}
							value={comment}
							maxLength={ANNOTATION_COMMENT_MAX_LENGTH}
							disabled={pending}
							aria-label={commentDraft ? t("comment.askAgentLabel") : t("chat.annotation.commentLabel")}
							placeholder={commentDraft ? t("comment.askAgentPlaceholder") : t("chat.annotation.commentPlaceholder")}
							className="board-scrollbar max-h-32 min-h-7 min-w-0 flex-1 resize-none self-center border-0 bg-transparent px-2 py-1 font-sans text-control leading-5 text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground disabled:opacity-60"
							onFocus={() => setPinned(true)}
							onChange={(event) => setComment(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Escape") {
									event.preventDefault();
									event.stopPropagation();
									onInvalid();
								} else if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing) {
									event.preventDefault();
									void activate(false);
								}
							}}
						/>
						{commentDraft ? commentButton : null}
						{onSide || checkingSide ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										type="button"
										variant="quiet"
										size="icon-xs"
										className="shrink-0"
										aria-label={t("sideChat.addToSideChat")}
										disabled={pending || checkingSide}
										onClick={() => void activate(true)}
									>
										<CornerDownRight aria-hidden="true" className="size-icon-sm" />
									</Button>
								</TooltipTrigger>
								<TooltipContent side="top">{t("sideChat.addToSideChat")}</TooltipContent>
							</Tooltip>
						) : null}
						{onRemove ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										type="button"
										variant="destructive-ghost"
										size="icon-xs"
										className="shrink-0"
										aria-label={t("chat.annotation.remove")}
										disabled={pending}
										onClick={() => void run(onRemove, true)}
									>
										<Trash2 aria-hidden="true" className="size-icon-sm" />
									</Button>
								</TooltipTrigger>
								<TooltipContent side="top">{t("chat.annotation.remove")}</TooltipContent>
							</Tooltip>
						) : null}
						<Tooltip>
							<TooltipTrigger asChild>
								<Button
									type="button"
									variant="primary"
									size="sm"
									className="shrink-0"
									aria-label={addLabel}
									disabled={pending}
									onClick={() => void activate(false)}
								>
									{addLabel}
									{editing ? null : <CornerDownLeft aria-hidden="true" className="size-icon-sm" />}
								</Button>
							</TooltipTrigger>
							{addKeys ? (
								<TooltipContent side="top" shortcut="add-selection-to-chat">
									<span className="sr-only">{shortcutKeysDescription(addKeys)}</span>
								</TooltipContent>
							) : null}
						</Tooltip>
					</div>
				</>}
				{error ? (
					<span
						role="alert"
						className="px-2 text-xs text-destructive break-words"
					>
						{translateDraft(error)}
					</span>
				) : null}
			</div>
		</TooltipProvider>
	);
}

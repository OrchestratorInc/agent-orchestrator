import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, CornerDownLeft, Send, Trash2 } from "@/components/app-icons";
import { matchesAppShortcut, shortcutBindingKeys } from "../../../shared/shortcuts";
import { isStrayEscape } from "../../lib/ime-escape";
import { aoBridge } from "../../lib/bridge";
import { isMacPlatform } from "../../lib/platform";
import { syncEdgeFade } from "../../hooks/useEdgeFade";
import { selectionToolbarClass } from "../../lib/selection-toolbar";
import { cn } from "../../lib/utils";
import { useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { useKeybindingsStore } from "../../stores/keybindings-store";
import { ANNOTATION_COMMENT_MAX_LENGTH } from "../chat/ChatSelectionActions";
import { shortcutKeysDescription } from "../ShortcutKeys";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../ui/tooltip";

/** Whether `event` is the app's Add to chat shortcut (Ctrl+L, or Cmd+L on a Mac, unless rebound). */
function isAddToChatShortcut(event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">): boolean {
	return matchesAppShortcut("add-selection-to-chat", {
		key: event.key, code: event.code, ctrl: event.ctrlKey,
		meta: event.metaKey, shift: event.shiftKey, alt: event.altKey,
	}, isMacPlatform(), useKeybindingsStore.getState().overrides);
}

type NoteLayer = { element: () => HTMLElement | null; close: () => void };
// The boxes open now, each with its element and how it closes.
const openBoxes = new Set<NoteLayer>();
// The thread lists open now.
const openLists = new Set<NoteLayer>();

/** Registers an open thread list with closeOneNoteLayer, until the returned call. */
export function registerOpenThreadList(list: NoteLayer): () => void {
	openLists.add(list);
	return () => void openLists.delete(list);
}

function closeLayerIn(layers: ReadonlySet<NoteLayer>, container: Element | null): boolean {
	for (const layer of layers) {
		const element = layer.element();
		if (!container || !element || !container.contains(element)) continue;
		layer.close();
		return true;
	}
	return false;
}

/** Closes one layer (box, shown note, thread list, comment mode); false lets the Escape go on. */
export function closeOneNoteLayer(container: Element | null, key: string | undefined): boolean {
	if (closeLayerIn(openBoxes, container)) return true;
	const notes = useArtifactCommentsStore.getState();
	if (key && notes.shown?.key === key) {
		notes.setShown(null);
		return true;
	}
	if (closeLayerIn(openLists, container)) return true;
	if (!key) return false;
	if (notes.pickingFor === key) notes.setPicking(null);
	else return false;
	return true;
}

/** The note box on part of an unpublished artifact; opened on an added note, it edits it. */
export function ArtifactNoteBox({
	autoFocus = true,
	className,
	initialText = "",
	label,
	onAdd,
	onAddToChat,
	onClose,
	onDraft,
	onRemove,
	onSendInChat,
	quote,
	requireText = false,
	sendDisabled = false,
}: {
	/** Off for a box that comes back with its file: the focus stays where it is. */
	autoFocus?: boolean;
	className?: string;
	initialText?: string;
	/** What the box comments on, for screen readers: "Comment on the selected text in notes.md". */
	label?: string;
	/** Adds (or saves) the note with the box's text, trimmed. */
	onAdd: (text: string) => void;
	/** Adds the note and puts it in the chat box: the Add to chat shortcut. Unset while editing. */
	onAddToChat?: (text: string) => void;
	onClose: () => void;
	/** Hears the box's text when it loses focus, closes or goes away, to open with it again. */
	onDraft?: (text: string) => void;
	/** Set on a note already added: the box edits it, and this removes it. */
	onRemove?: () => void;
	/** Adds the note and sends it to the agent now: the Send in chat icon and Ctrl/Cmd+Enter. Unset while editing. */
	onSendInChat?: (text: string) => void;
	/** The text the note is on: copying with nothing selected in the box copies it. */
	quote?: string;
	/** A note on the whole file needs a comment even for Add to chat, which can quote a part of the file alone. */
	requireText?: boolean;
	/** Send in chat shows but cannot be used: the session takes no messages. */
	sendDisabled?: boolean;
}) {
	const { t } = useTranslation();
	const editing = Boolean(onRemove);
	const [text, setText] = useState(initialText);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	// Added or closed, the box has nothing left to keep.
	const done = useRef(false);
	const draft = useRef({ text, onDraft });
	draft.current = { text, onDraft };
	useEffect(() => () => {
		if (!done.current) draft.current.onDraft?.(draft.current.text);
	}, []);
	// Gives focus back to what held it when the box opened, unless focus has since moved elsewhere.
	const [opener] = useState(() => (typeof document === "undefined" ? null : document.activeElement));
	useEffect(() => () => {
		window.requestAnimationFrame(() => {
			const active = document.activeElement;
			if (active && active !== document.body) return;
			if (opener instanceof HTMLElement && opener !== document.body && opener.isConnected) opener.focus({ preventScroll: true });
		});
	}, [opener]);
	const mac = isMacPlatform();
	const sendKeys = shortcutBindingKeys({ key: "↵", ctrl: !mac, meta: mac, shift: false, alt: false }, mac);
	const addKeys = shortcutBindingKeys({ key: "↵", ctrl: false, meta: false, shift: false, alt: false }, mac);
	useEffect(() => {
		if (!autoFocus) return;
		const frame = window.requestAnimationFrame(() => {
			const textarea = textareaRef.current;
			if (!textarea) return;
			textarea.focus({ preventScroll: true });
			// Editing starts at the end of what is there.
			textarea.setSelectionRange(textarea.value.length, textarea.value.length);
		});
		return () => window.cancelAnimationFrame(frame);
	}, [autoFocus]);
	const empty = !text.trim();
	const blocked = requireText && empty;
	const add = (then: "note" | "chat" | "send" = "note") => {
		if ((then === "chat" ? blocked : empty) || (then === "send" && sendDisabled)) return;
		done.current = true;
		if (then === "chat" && onAddToChat && !editing) onAddToChat(text.trim());
		else if (then === "send" && onSendInChat && !editing) onSendInChat(text.trim());
		else onAdd(text.trim());
	};
	const close = () => {
		if (!done.current) onDraft?.(text);
		done.current = true;
		onClose();
	};
	const boxRef = useRef<HTMLDivElement | null>(null);
	// The box sits above the overlay layer, so its tooltips open inside it to show on top.
	const [tooltipLayer, setTooltipLayer] = useState<HTMLDivElement | null>(null);
	const setBox = useCallback((element: HTMLDivElement | null) => {
		boxRef.current = element;
		setTooltipLayer(element);
	}, []);
	// A long comment scrolls with no scrollbar, its cut-off edge fading out.
	useEffect(() => {
		const box = textareaRef.current;
		if (box) syncEdgeFade(box);
	}, [text]);
	const closeRef = useRef(close);
	closeRef.current = close;
	useEffect(() => {
		const entry = { element: () => boxRef.current, close: () => closeRef.current() };
		openBoxes.add(entry);
		return () => void openBoxes.delete(entry);
	}, []);
	const addLabel = editing ? t("chat.annotation.save") : t("artifactComments.local.addNote");
	const chatLabel = t("artifactComments.local.sendInChat");
	// The quoted text, unless the box has its own text selected.
	const quoteToCopy = (box: HTMLTextAreaElement) => (quote && box.selectionStart === box.selectionEnd ? quote : undefined);
	return (
		<TooltipProvider>
			<div
				className={cn(selectionToolbarClass, "w-130 max-w-full flex-col flex-nowrap gap-3 rounded-(--radius-overlay) p-3", className)}
				data-artifact-comment-ui=""
				data-artifact-note-box=""
				data-testid="artifact-note-box"
				ref={setBox}
				onKeyDown={(event) => {
					// Esc closes it, even when a surface around it already marked the Escape as handled.
					if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
					event.preventDefault();
					event.stopPropagation();
					close();
				}}
				onMouseDown={(event) => {
					// Pressing the box's buttons keeps the caret in the comment.
					if (event.target !== textareaRef.current) event.preventDefault();
				}}
			>
				{quote ? <blockquote className="line-clamp-3 border-l-2 border-border-strong pl-2.5 text-xs leading-5 break-words text-muted-foreground">{quote}</blockquote> : null}
				<div className="flex items-end gap-2">
					<textarea
						aria-label={label ?? t("chat.annotation.commentLabel")}
						className="edge-fade scrollbar-none max-h-32 min-h-7 min-w-0 flex-1 resize-none self-center border-0 bg-transparent px-2 py-1 font-sans text-control leading-5 text-foreground outline-none field-sizing-content placeholder:text-muted-foreground"
						maxLength={ANNOTATION_COMMENT_MAX_LENGTH}
						onBlur={() => {
							if (!done.current) onDraft?.(text);
						}}
						onChange={(event) => {
							const next = event.target.value;
							// Told as it changes, so a press outside that closes an empty box keeps a written one.
							if (Boolean(next.trim()) !== Boolean(text.trim())) onDraft?.(next);
							setText(next);
						}}
						onScroll={(event) => void syncEdgeFade(event.currentTarget)}
						onCopy={(event) => {
							const copied = quoteToCopy(event.currentTarget);
							if (copied === undefined) return;
							event.preventDefault();
							event.clipboardData.setData("text/plain", copied);
						}}
						onKeyDown={(event) => {
							if (event.nativeEvent.isComposing || event.keyCode === 229) return;
							if (isStrayEscape(event.nativeEvent)) {
								event.preventDefault();
								event.stopPropagation();
							} else if (event.key === "Escape") {
								event.preventDefault();
								event.stopPropagation();
								close();
							} else if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
								event.preventDefault();
								event.stopPropagation();
								if (!event.repeat) add();
							} else if (event.key === "Enter" && !event.shiftKey && !event.altKey && (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) {
								event.preventDefault();
								event.stopPropagation();
								if (!event.repeat && onSendInChat) add("send");
							} else if (isAddToChatShortcut(event.nativeEvent)) {
								event.preventDefault();
								event.stopPropagation();
								if (!event.repeat) add("chat");
							} else if (event.key.toLowerCase() === "c" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
								// The page selection went when the box took focus: Cmd/Ctrl+C copies the quote.
								const copied = quoteToCopy(event.currentTarget);
								if (copied === undefined) return;
								event.preventDefault();
								void aoBridge.clipboard.writeText(copied);
							}
						}}
						placeholder={t("chat.annotation.commentPlaceholder")}
						ref={textareaRef}
						rows={1}
						value={text}
					/>
					{onRemove ? (
						<Tooltip>
							<TooltipTrigger asChild>
								<Button aria-label={t("chat.annotation.remove")} onClick={() => {
									done.current = true;
									onRemove();
								}} className="shrink-0" size="icon-xs" type="button" variant="destructive-ghost">
									<Trash2 aria-hidden="true" className="size-icon-sm" />
								</Button>
							</TooltipTrigger>
							<TooltipContent container={tooltipLayer} side="top">{t("chat.annotation.remove")}</TooltipContent>
						</Tooltip>
					) : null}
					{onSendInChat && !editing ? (
						<Tooltip>
							<TooltipTrigger asChild>
								<Button aria-label={chatLabel} className="shrink-0" disabled={empty || sendDisabled} onClick={() => add("send")} size="icon-sm" type="button" variant="secondary">
									<Send aria-hidden="true" className="size-icon-sm" />
								</Button>
							</TooltipTrigger>
							<TooltipContent container={tooltipLayer} keys={sendKeys} side="top">
								{chatLabel}
								<span className="sr-only">{shortcutKeysDescription(sendKeys)}</span>
							</TooltipContent>
						</Tooltip>
					) : null}
					<Tooltip>
						<TooltipTrigger asChild>
							<Button aria-label={addLabel} className="shrink-0" disabled={empty} onClick={() => add()} size="icon-sm" type="button" variant="primary">
								{editing ? <Check aria-hidden="true" className="size-icon-sm" /> : <CornerDownLeft aria-hidden="true" className="size-icon-sm" />}
							</Button>
						</TooltipTrigger>
						<TooltipContent container={tooltipLayer} keys={addKeys} side="top">
							{addLabel}
							<span className="sr-only">{shortcutKeysDescription(addKeys)}</span>
						</TooltipContent>
					</Tooltip>
				</div>
			</div>
		</TooltipProvider>
	);
}

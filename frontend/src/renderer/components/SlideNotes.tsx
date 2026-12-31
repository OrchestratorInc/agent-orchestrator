import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Bold, ChevronDown, ChevronRight, Italic, List, ListOrdered } from "@/components/app-icons";
import type { ArtifactPageEdits } from "../hooks/useArtifactPageEdits";
import { escapeText } from "../lib/artifact-text-edits";
import { aoBridge } from "../lib/bridge";
import { placeOfSlide } from "../lib/slide-deck";
import { BLANK_NOTE, cleanNotes, mergeNotes, noteBlockOf, noteBlocks, notesText, slideNotes } from "../lib/slide-notes";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { useArtifactBar } from "./artifact-comments/artifact-bar";
import { EditorTool, EditorToolDivider } from "./editor/EditorTool";
import { Pressable } from "./ui/pressable";

const OPEN_KEY = "ao.slides.notesOpen";
const SAVE_DELAY_MS = 1_500;
/** Typing without a pause is saved at least this often. */
const SAVE_MAX_WAIT_MS = 5_000;
const FORMATS = [
	{ command: "bold", icon: Bold, label: "artifacts.slides.tools.bold" },
	{ command: "italic", icon: Italic, label: "artifacts.slides.tools.italic" },
	{ command: "insertUnorderedList", icon: List, label: "artifacts.slides.notes.bullets" },
	{ command: "insertOrderedList", icon: ListOrdered, label: "artifacts.slides.notes.numbers" },
] as const;
type Format = (typeof FORMATS)[number]["command"];
/** Notes typed on the slide at `index` of `deck`, which were `before` until then: asked when they are written, as a save ahead of them may fail. */
export type SlideNotesSave = {
	before: () => string;
	deck: readonly string[];
	/** Newer notes are on their way too, so these need no further try. */
	followed: () => boolean;
	html: string;
	index: number;
	/** They were not written; `refused` when the file no longer has a place for them. */
	onLost: (refused: boolean) => void;
	/** `written` is what the file has now, `both` whether it holds two versions of the same paragraphs. */
	onSaved: (written: string, both: boolean) => void;
};
export type SaveSlideNotes = (save: SlideNotesSave) => void;

function readOpen(): boolean {
	try {
		return window.localStorage.getItem(OPEN_KEY) !== "false";
	} catch {
		return true;
	}
}

/** The shown slide's speaker notes, under the stage. Without `onSave` they are only read, and a slide with none shows nothing. */
export function SlideNotes({ edits, index, onPick, onSave, slides }: { edits: Pick<ArtifactPageEdits, "discardUnsaved" | "registerHandover">; index: number; onPick: (index: number) => void; onSave?: SaveSlideNotes; slides: readonly string[] }) {
	const { t } = useTranslation();
	const bar = useArtifactBar();
	const [open, setOpen] = useState(readOpen);
	const [formats, setFormats] = useState<ReadonlySet<Format>>(new Set());
	// One field for each slide picked; it is kept when the slide written on moves, and the view goes with it.
	const [field, setField] = useState({ index, key: 0 });
	if (field.index !== index) setField({ index, key: field.key + 1 });
	const onFollow = (to: number) => {
		setField({ ...field, index: to });
		onPick(to);
	};
	const slide = slides[index]!;
	const html = useMemo(() => slideNotes(slide), [slide]);
	if (!onSave && !html) return null;
	const toggle = () => {
		setOpen(!open);
		try {
			window.localStorage.setItem(OPEN_KEY, String(!open));
		} catch { /* the choice lasts until the viewer closes */ }
	};
	const Chevron = open ? ChevronDown : ChevronRight;
	const panel = (
		<section aria-label={t("artifacts.slides.notes.title")} className="flex shrink-0 flex-col border-t border-border bg-background">
			<div className="flex h-8 items-center gap-0.5 px-2">
				<Pressable aria-expanded={open} className="flex items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60" onClick={toggle}>
					<Chevron aria-hidden="true" className="size-icon-xs" />
					{t("artifacts.slides.notes.title")}
				</Pressable>
				<span className="flex-1" />
				{open && onSave ? (
					<div aria-label={t("artifacts.slides.notes.tools")} className="flex items-center gap-0.5" onMouseDown={(event) => event.preventDefault()} role="toolbar">
						{FORMATS.map(({ command, icon: Icon, label }) => (
							<span className="contents" key={command}>
								{command === "insertUnorderedList" ? <EditorToolDivider /> : null}
								<EditorTool label={t(label)} onClick={() => document.execCommand(command)} pressed={formats.has(command)}>
									<Icon aria-hidden="true" className="size-icon-sm" />
								</EditorTool>
							</span>
						))}
					</div>
				) : null}
			</div>
			{open ? <NotesField edits={edits} html={html} index={index} key={field.key} onFollow={onFollow} onFormats={setFormats} onSave={onSave} slides={slides} /> : null}
		</section>
	);
	return bar?.below ? createPortal(panel, bar.below) : panel;
}

/** In an item with no text yet, the selection is in the item itself. */
const inList = (node: Node | null | undefined) => Boolean((node instanceof Element ? node : node?.parentElement)?.closest("li"));

/** Puts `html` in the field and leaves the paragraphs it already has alone, so the caret stays where it is. */
function showNotes(field: HTMLElement, html: string): void {
	const selection = document.getSelection();
	const caret = selection?.anchorNode && field !== selection.anchorNode && field.contains(selection.anchorNode) ? selection.anchorNode : null;
	const had = [...field.childNodes].map((node) => ({ node, block: noteBlockOf(node) }));
	const drop = (nodes: typeof had) => {
		for (const { node, block } of nodes) if (block !== BLANK_NOTE || !node.contains(caret)) node.remove();
	};
	let at = 0;
	for (const block of noteBlocks(html)) {
		const found = had.findIndex((each, i) => i >= at && each.block === block);
		if (found >= 0) {
			drop(had.slice(at, found));
			at = found + 1;
			continue;
		}
		const made = document.createElement("template");
		made.innerHTML = block;
		field.insertBefore(made.content, had[at]?.node ?? null);
	}
	drop(had.slice(at));
	if (caret && !field.contains(caret)) {
		selection!.selectAllChildren(field);
		selection!.collapseToEnd();
	}
}

/** Notes on their way to the file. Those that `followed` them hold their text too. */
interface Sending {
	before: () => string;
	followed: boolean;
	html: string;
	saved: boolean;
}

function NotesField({ edits: { discardUnsaved, registerHandover }, html, index, onFollow, onFormats, onSave, slides }: {
	edits: Pick<ArtifactPageEdits, "discardUnsaved" | "registerHandover">;
	html: string;
	index: number;
	/** The slide being written on is at another place now. */
	onFollow: (index: number) => void;
	onFormats: (formats: ReadonlySet<Format>) => void;
	onSave?: SaveSlideNotes;
	slides: readonly string[];
}) {
	const { t } = useTranslation();
	const fieldRef = useRef<HTMLDivElement>(null);
	// The deck the field's slide was last found in: what is typed belongs to that slide, wherever it is by then.
	const from = useRef({ deck: slides, index });
	// The notes in the file that the field was last brought in line with, and those on their way there.
	const base = useRef<string | null>(null);
	const sent = useRef<Sending | null>(null);
	const typed = useRef(false);
	// The last save did not reach the file: closing the window asks until the text is saved, copied or typed back.
	const unsaved = useRef(false);
	const mounted = useRef(false);
	const timer = useRef<number | undefined>(undefined);
	// When the text waiting to be saved began to wait.
	const waitingSince = useRef<number | null>(null);
	const [empty, setEmpty] = useState(!html);
	const latest = useRef({ discardUnsaved, html, index, onFollow, onSave, slides, t });
	latest.current = { discardUnsaved, html, index, onFollow, onSave, slides, t };

	const work = useMemo(() => {
		const tell = (both: boolean) => {
			const { t: say } = latest.current;
			if (both) useUiStore.getState().showGlobalToast(say("artifacts.slides.notes.bothKept"), say("artifacts.slides.notes.bothKeptDetail"));
		};
		const lose = (notes: string) => {
			const { t: say } = latest.current;
			const text = notesText(notes);
			if (!text) return;
			useUiStore.getState().showGlobalToast(say("artifacts.editText.failed"), say("artifacts.slides.notes.lostDetail"), {
				action: { label: say("artifacts.slides.notes.copyText"), run: () => void aoBridge.clipboard.writeText(text).then(latest.current.discardUnsaved) },
				durationMs: 0,
				tone: "error",
			});
		};
		const later = (field: HTMLElement) => {
			window.clearTimeout(timer.current);
			waitingSince.current ??= Date.now();
			timer.current = window.setTimeout(() => flush(field), Math.max(0, Math.min(SAVE_DELAY_MS, waitingSince.current + SAVE_MAX_WAIT_MS - Date.now())));
		};
		/**
		 * Saves what was typed. `leaving`: the field is about to show something else, so it cannot try again.
		 * `now`: a save still on its way is not waited for, but followed by this one.
		 */
		const flush = (field: HTMLElement, leaving = false, now = leaving) => {
			window.clearTimeout(timer.current);
			const last = sent.current;
			if (!typed.current || (last && !now)) return;
			const next = cleanNotes(field.innerHTML);
			const had = base.current ?? "";
			const before = () => (last ? (last.saved ? last.html : last.before()) : had);
			const { onSave: save } = latest.current;
			if (!save && !leaving) return;
			typed.current = false;
			waitingSince.current = null;
			if (next === (last?.html ?? had)) {
				if (!last && unsaved.current) latest.current.discardUnsaved();
				if (!last) unsaved.current = false;
				return;
			}
			if (!save) return lose(next);
			const sending: Sending = { before, followed: false, html: next, saved: false };
			if (last) last.followed = true;
			sent.current = leaving ? null : sending;
			save({
				...from.current,
				before,
				followed: () => sending.followed,
				html: next,
				onSaved: (written, both) => {
					sending.saved = true;
					unsaved.current = false;
					tell(both);
					if (leaving || sending.followed) return;
					sent.current = null;
					if (mounted.current) take(field, next, written);
				},
				onLost: (refused) => {
					// The save that followed has this text too.
					if (sending.followed) return;
					if (leaving) return lose(next);
					sent.current = null;
					if (!mounted.current) return lose(next);
					unsaved.current = true;
					typed.current = true;
					base.current = before();
					catchUp(field);
					// Still unsaved, so leaving the field or the slide tries again.
					if (refused && typed.current) useUiStore.getState().showGlobalToast(latest.current.t("artifacts.slides.changed"), undefined, "error");
				},
			});
		};
		/** Brings the field from `before` to what the file has now, and keeps what was typed since. */
		const take = (field: HTMLElement, before: string, theirs: string) => {
			window.clearTimeout(timer.current);
			const shown = cleanNotes(field.innerHTML);
			const merged = mergeNotes(before, typed.current ? shown : before, theirs);
			base.current = theirs;
			typed.current = merged.html !== theirs;
			if (!typed.current) waitingSince.current = null;
			if (merged.html !== shown) {
				showNotes(field, merged.html);
				setEmpty(!merged.html);
			}
			if (typed.current) later(field);
			tell(merged.both);
		};
		const catchUp = (field: HTMLElement) => {
			if (sent.current !== null) return;
			const { html: shown, index: at, onFollow: follow, slides: deck } = latest.current;
			const place = deck === from.current.deck ? at : placeOfSlide(deck, from.current.deck, from.current.index);
			const following = place !== at && place >= 0 && (typed.current || document.activeElement === field);
			const left = place !== at && !following;
			if (left) {
				flush(field, true);
				unsaved.current = false;
			}
			from.current = { deck, index: following ? place : at };
			const theirs = following ? slideNotes(deck[place]!) : shown;
			if (following) follow(place);
			if (left || base.current === null) take(field, theirs, theirs);
			else if (theirs !== base.current) take(field, base.current, theirs);
		};
		return { catchUp, flush, later };
	}, []);

	useLayoutEffect(() => {
		if (fieldRef.current) work.catchUp(fieldRef.current);
	}, [html, slides, work]);
	useLayoutEffect(() => {
		const field = fieldRef.current;
		mounted.current = true;
		return () => {
			mounted.current = false;
			if (field) work.flush(field, true);
		};
	}, [work]);

	const handOver = useCallback(() => {
		if (fieldRef.current) work.flush(fieldRef.current, false, true);
	}, [work]);
	const editable = onSave !== undefined;
	useEffect(() => (editable ? registerHandover(handOver) : undefined), [editable, handOver, registerHandover]);

	useEffect(() => {
		const read = () => {
			const field = fieldRef.current;
			if (!field || document.activeElement !== field) return onFormats(new Set());
			onFormats(new Set(FORMATS.map(({ command }) => command).filter((command) => document.queryCommandState(command))));
		};
		document.addEventListener("selectionchange", read);
		return () => {
			document.removeEventListener("selectionchange", read);
			onFormats(new Set());
		};
	}, [onFormats]);

	const onInput = () => {
		const field = fieldRef.current;
		if (!field) return;
		setEmpty(!field.textContent && !field.querySelector("li"));
		typed.current = true;
		work.later(field);
	};
	const onKeyDown = (event: KeyboardEvent) => {
		const command = event.metaKey || event.ctrlKey;
		if (command && !event.altKey && !event.shiftKey && /^[bi]$/i.test(event.key)) document.execCommand(/b/i.test(event.key) ? "bold" : "italic");
		else if (event.key === "Tab" && !command && inList(document.getSelection()?.anchorNode)) document.execCommand(event.shiftKey ? "outdent" : "indent");
		else if (event.key === "Escape") fieldRef.current?.blur();
		else return;
		event.preventDefault();
		event.stopPropagation();
	};
	const onPaste = (event: ClipboardEvent) => {
		event.preventDefault();
		const rich = event.clipboardData.getData("text/html");
		const text = event.clipboardData.getData("text/plain");
		if (!rich && !/\n/.test(text)) {
			document.execCommand("insertText", false, text);
			return;
		}
		const pasted = cleanNotes(rich || text.split(/\r?\n/).map((line) => `<p>${escapeText(line) || "<br>"}</p>`).join(""));
		// One line joins the line it is pasted into.
		const line = /^<p>((?:(?!<\/p>).)*)<\/p>$/.exec(pasted)?.[1];
		document.execCommand("insertHTML", false, line ?? pasted);
	};
	return (
		<div className="relative h-28 overflow-y-auto px-3 pb-3 text-sm text-foreground">
			{empty && onSave ? <span aria-hidden="true" className="pointer-events-none absolute text-muted-foreground">{t("artifacts.slides.notes.placeholder")}</span> : null}
			<div
				aria-label={t("artifacts.slides.notes.item", { number: index + 1 })}
				aria-multiline="true"
				className={cn("slide-notes__text min-h-full outline-none", onSave && "cursor-text")}
				contentEditable={onSave ? true : undefined}
				onBlur={(event) => work.flush(event.currentTarget)}
				onDrop={(event) => event.preventDefault()}
				onFocus={() => document.execCommand("defaultParagraphSeparator", false, "p")}
				onInput={onInput}
				onKeyDown={onSave ? onKeyDown : undefined}
				onPaste={onPaste}
				ref={fieldRef}
				role={onSave ? "textbox" : undefined}
				suppressContentEditableWarning
				tabIndex={onSave ? undefined : 0}
			/>
		</div>
	);
}

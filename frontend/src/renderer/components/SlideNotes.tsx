import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Bold, ChevronDown, ChevronRight, Italic, List, ListOrdered } from "@/components/app-icons";
import { escapeText } from "../lib/artifact-text-edits";
import { cleanNotes, slideNotes } from "../lib/slide-notes";
import { cn } from "../lib/utils";
import { useArtifactBar } from "./artifact-comments/artifact-bar";
import { EditorTool, EditorToolDivider } from "./editor/EditorTool";
import { Pressable } from "./ui/pressable";

const OPEN_KEY = "ao.slides.notesOpen";
const SAVE_DELAY_MS = 1_500;
const FORMATS = [
	{ command: "bold", icon: Bold, label: "artifacts.slides.tools.bold" },
	{ command: "italic", icon: Italic, label: "artifacts.slides.tools.italic" },
	{ command: "insertUnorderedList", icon: List, label: "artifacts.slides.notes.bullets" },
	{ command: "insertOrderedList", icon: ListOrdered, label: "artifacts.slides.notes.numbers" },
] as const;
type Format = (typeof FORMATS)[number]["command"];
/** Writes the notes typed on `slide`, seen at `index`; `onLost` runs when they were not written. */
export type SaveSlideNotes = (index: number, slide: string, html: string, onLost: () => void) => void;

function readOpen(): boolean {
	try {
		return window.localStorage.getItem(OPEN_KEY) !== "false";
	} catch {
		return true;
	}
}

/** The shown slide's speaker notes, under the stage. Without `onSave` they are only read, and a slide with none shows nothing. */
export function SlideNotes({ index, onSave, slide }: { index: number; onSave?: SaveSlideNotes; slide: string }) {
	const { t } = useTranslation();
	const bar = useArtifactBar();
	const [open, setOpen] = useState(readOpen);
	const [formats, setFormats] = useState<ReadonlySet<Format>>(new Set());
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
			{open ? <NotesField html={html} index={index} key={index} onFormats={setFormats} onSave={onSave} slide={slide} /> : null}
		</section>
	);
	return bar?.below ? createPortal(panel, bar.below) : panel;
}

/** In an item with no text yet, the selection is in the item itself. */
const inList = (node: Node | null | undefined) => Boolean((node instanceof Element ? node : node?.parentElement)?.closest("li"));

function NotesField({ html, index, onFormats, onSave, slide }: {
	html: string;
	index: number;
	onFormats: (formats: ReadonlySet<Format>) => void;
	onSave?: SaveSlideNotes;
	slide: string;
}) {
	const { t } = useTranslation();
	const fieldRef = useRef<HTMLDivElement>(null);
	// What was typed and not saved yet belongs to the slide it was typed on, wherever that is by then.
	const typedOn = useRef<{ index: number; slide: string; lost?: boolean } | null>(null);
	const timer = useRef<number | undefined>(undefined);
	const saved = useRef<string | null>(null);
	const [empty, setEmpty] = useState(!html);
	const save = useRef(onSave);
	save.current = onSave;

	useLayoutEffect(() => {
		const field = fieldRef.current;
		if (!field || saved.current === html) return;
		window.clearTimeout(timer.current);
		typedOn.current = null;
		saved.current = html;
		field.innerHTML = html;
		setEmpty(!html);
	}, [html]);

	const flush = useCallback((field: HTMLElement | null) => {
		window.clearTimeout(timer.current);
		const on = typedOn.current;
		typedOn.current = null;
		if (!on || !field) return;
		const next = cleanNotes(field.innerHTML);
		const before = saved.current;
		if (next === before) return;
		saved.current = next;
		save.current?.(on.index, on.slide, next, () => {
			if (saved.current === next) saved.current = before;
			// Still unsaved, so leaving the field or the slide tries again.
			typedOn.current ??= { ...on, lost: true };
		});
	}, []);
	useLayoutEffect(() => {
		const field = fieldRef.current;
		return () => flush(field);
	}, [flush]);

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
		if (!typedOn.current || typedOn.current.lost) typedOn.current = { index, slide };
		window.clearTimeout(timer.current);
		timer.current = window.setTimeout(() => flush(field), SAVE_DELAY_MS);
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
				onBlur={(event) => flush(event.currentTarget)}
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

import { closestCenter, DndContext, type Active, type DragEndEvent, type Over } from "@dnd-kit/core";
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
	Bold,
	ChevronDown,
	ChevronUp,
	Circle,
	Download,
	Frame,
	Image,
	Italic,
	Maximize2,
	Minimize2,
	Minus,
	Monitor,
	MoreHorizontal,
	Play,
	Plus,
	Presentation,
	Shapes,
	Square,
	SquareRoundCorner,
	Table2,
	TextAlignCenter,
	TextAlignEnd,
	TextAlignJustify,
	TextAlignStart,
	Type,
	Underline,
} from "@/components/app-icons";
import { useArtifactPageEdits } from "../hooks/useArtifactPageEdits";
import { usePostDragClickGuard, useReorderSensors } from "../hooks/useRowReorder";
import type { ArtifactFrameOwner } from "../lib/artifact-frame-cache";
import { DESIGN_PROPS, readPickedElement, type DesignStyle, type PickedElement } from "../lib/canvas-comments";
import { holdWindowChatDraftRisk } from "../lib/chat-draft-boundary";
import { colorBehind } from "../lib/color";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { removeSourceElement, setSourceAttributes, type SourceStyle } from "../lib/artifact-source-edits";
import { type DesignEdit, mergeDesignEdits, pxNumber } from "../lib/canvas-design";
import { documentFonts } from "../lib/local-fonts";
import { openPresenterWindow } from "../lib/presenter-window";
import { changeSlide, changeSlideNotes, deckPage, drawnDeck, insertOnSlide, readSlideDeck, slideAfter, type SlideChange, type SlideInsert } from "../lib/slide-deck";
import { cn } from "../lib/utils";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { useUiStore } from "../stores/ui-store";
import { useArtifactBar } from "./artifact-comments/artifact-bar";
import { useFrameIn } from "./artifact-comments/LocalArtifactPageComments";
import { noteBridgeTheme } from "./artifact-comments/useCommentBridge";
import { ArtifactPageFrame } from "./ArtifactPageFrame";
import { ArtifactPageTextEditing } from "./ArtifactPageTextEditor";
import { ColorButton, useColorSwatches, type ColorChange, type ColorSwatch } from "./editor/ColorPicker";
import { EditorTool, EditorToolDivider } from "./editor/EditorTool";
import { FontPicker } from "./editor/FontPicker";
import { IconChoice } from "./editor/IconChoice";
import { SelectionBox, type Edge, type Handle } from "./editor/SelectionBox";
import { NumberField } from "./editor/NumberField";
import { SlideExportDialog } from "./SlideExportDialog";
import { SlideNotes, type SlideNotesSave } from "./SlideNotes";
import { SlidePresenter } from "./SlidePresenter";
import { SortableDropLine } from "./SortableDropLine";
import { Button } from "./ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "./ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Pressable } from "./ui/pressable";

const THUMB_WIDTH = 128;
const THUMB_HEIGHT = 72;
const THUMB_GAP = 12;
/** `rounded-xs`, which the pictures need as a number. */
const THUMB_RADIUS = 4;
const noLayoutAnimation = () => false;
/** The floating rail's width (`p-3`, the numbers, `gap-2`, a picture, its 1px edge) and the inset around it: the slide is drawn beside it. */
const RAIL_SPACE = 8 + 12 + 16 + 8 + THUMB_WIDTH + 12 + 2;
const TOOLBAR_GAP = 8;
// Below this the rail hides at the edge, opened on hover over the slide; above it, it stays beside the slide.
const DOCK_MIN_WIDTH = 760;
const RAIL_CLOSE_DELAY_MS = 60;
const STAGE_SWAP_TIMEOUT_MS = 3000;
// How long a deck stays on screen after its file has no slides, as while an agent empties it and writes it again.
const EMPTY_DECK_GRACE_MS = 2000;
const EMPTY_DECK_RETRIES = 4;
// Each opening of a deck, so its stage never takes a parked frame of an earlier version than the source it edits.
let openings = 0;
/** How far apart the grip's marks move as the rail opens, against their spacing in the grip. */
const RAIL_SPREAD = 2.5;
/** The rail's size against its own as it starts to open from the grip, and as it finishes closing into it. */
const RAIL_FOLDED = 0.5;
// The grip's gutter: its inset, its width and a gap before the slide.
const GRIP_SPACE = 8 + 22 + 4;
const MAX_GRIP_TICKS = 12;
const RADII = [0, 8, 16, 32, 64] as const;
const MIN_FONT_SIZE = 4;
const MAX_FONT_SIZE = 400;
const MAX_STROKE = 64;
/** The rail's padding (`p-3`) and edge around its pictures: its corners are theirs plus that, so the two run parallel. */
const RAIL_RADIUS = THUMB_RADIUS + 12 + 1;
/** The picked slide's outline sits 2px outside its picture. */
const OUTLINE_RADIUS = THUMB_RADIUS + 2;
/** Text's height follows its lines: only its sides are dragged. */
const TEXT_EDGES: readonly Edge[] = ["e", "w"];
const floatingSurface = "editor-surface border shadow-(--shadow-popover)";
const PATH = /^body(>[A-Za-z][A-Za-z0-9-]*:[1-9][0-9]*)+$/;
const MOVED = /^-?\d+(\.\d+)?px( -?\d+(\.\d+)?px)?$/;
const PAGE_EDIT_STYLE: Readonly<Record<string, RegExp>> = {
	translate: MOVED,
	width: MOVED,
	height: /^(-?\d+(\.\d+)?px|auto)$/,
	"overflow-wrap": /^anywhere$/,
	"white-space": /^(normal|pre-wrap)$/,
	"z-index": /^\d{1,6}$/,
	position: /^relative$/,
};

type Picked = PickedElement & { kind: "text" | "image" | "box"; editing: boolean };
/** A change the page made by hand: a box moved or resized, or removed. */
type StyleEdit = Omit<DesignEdit, "style"> & { style: SourceStyle };
type PageEdit = { edit: StyleEdit; remove: boolean };
type Selecting = { path: string; typeIn: boolean };

function readPicked(values: Record<string, unknown>): Picked | null {
	const element = readPickedElement(values);
	if (!element) return null;
	const kind = values.kind === "text" || values.kind === "image" ? values.kind : "box";
	return { ...element, kind, editing: values.editing === true };
}

/** What the page reports it did to a box by hand. Only where it is and its size are taken. */
function readStyleEdit(values: unknown): StyleEdit | null {
	if (!values || typeof values !== "object") return null;
	const { path, tag, style } = values as Record<string, unknown>;
	if (typeof path !== "string" || path.length > 2048 || !PATH.test(path) || typeof tag !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(tag)) return null;
	const moved: Record<string, string> = {};
	if (style && typeof style === "object") {
		for (const [prop, allowed] of Object.entries(PAGE_EDIT_STYLE)) {
			const value = (style as Record<string, unknown>)[prop];
			if (typeof value === "string" && allowed.test(value)) moved[prop] = value;
		}
	}
	return { path, tag, style: moved };
}

function readPageEdit(values: Record<string, unknown>): PageEdit | null {
	const edit = readStyleEdit(values);
	return edit ? { edit, remove: values.remove === true } : null;
}

/**
 * A local slide deck: the slide being looked at, with every slide small beside
 * it to pick, add, duplicate, move and delete. Everything on the slide is a
 * box to pick, move, resize, restyle and type into. Each change is written into
 * the deck's one HTML file. A file whose slides cannot be told apart shows as
 * the page it is.
 */
type SlideDeckViewProps = {
	name: string;
	owner: ArtifactFrameOwner;
	page: string;
	path: string;
	rawUrl?: string;
	readOnly: boolean;
	revision: string;
	sessionId: string;
	toolbarHost: HTMLElement | null;
};

/** The viewer renders often for reasons of its own; the deck only for its own props, its owner by what it names. */
function sameDeckProps(before: SlideDeckViewProps, after: SlideDeckViewProps): boolean {
	return before.name === after.name && before.page === after.page && before.path === after.path && before.rawUrl === after.rawUrl
		&& before.readOnly === after.readOnly && before.revision === after.revision && before.sessionId === after.sessionId
		&& before.toolbarHost === after.toolbarHost && before.owner.sessionId === after.owner.sessionId && before.owner.path === after.owner.path;
}

export const SlideDeckView = memo(function SlideDeckView({ name, owner, page, path, rawUrl, readOnly, revision, sessionId, toolbarHost }: SlideDeckViewProps) {
	const { t } = useTranslation();
	const edits = useArtifactPageEdits({ path, rawUrl, revision, sessionId });
	const { change, hold, stepHistory, typing, unreadable } = edits;
	useEffect(() => hold(), [hold]);
	const readSlides = useMemo(() => (edits.content === null ? null : readSlideDeck(edits.content)?.slides ?? null), [edits.content]);
	// A file without slides for a moment, as an agent empties it and writes it again, keeps the last good deck and what is being typed
	// on it, until a readable one arrives. One that stays without slides, once nothing is being typed, shows as a page.
	const [good, setGood] = useState<{ content: string; slides: string[]; shown: string } | null>(null);
	if (readSlides && edits.content !== null && (good === null || good.content !== edits.content || good.shown !== edits.shown)) setGood({ content: edits.content, slides: readSlides, shown: edits.shown });
	const gap = !readSlides && edits.content !== null && good !== null;
	const [gapOver, setGapOver] = useState(false);
	useEffect(() => {
		if (!gap) {
			setGapOver(false);
			return;
		}
		if (typing || gapOver) return;
		const timer = window.setTimeout(() => setGapOver(true), EMPTY_DECK_GRACE_MS);
		return () => window.clearTimeout(timer);
	}, [gap, gapOver, typing]);
	const kept = gap && !gapOver ? good : null;
	// The deck kept on screen is not the file's content, so nothing done on it is written into the file.
	const keptRef = useRef(kept);
	keptRef.current = kept;
	const content = kept ? kept.content : edits.content;
	const slides = kept ? kept.slides : readSlides;
	const [opening] = useState(() => (openings += 1));
	const stageRevision = `${kept ? kept.shown : edits.shown}@${opening}`;
	const [picked, setPicked] = useState(0);
	const [selecting, setSelecting] = useState<Selecting | null>(null);
	const count = slides?.length ?? 0;
	const index = Math.max(0, Math.min(picked, count - 1));
	const refused = useCallback(() => useUiStore.getState().showGlobalToast(t("artifacts.slides.changed"), undefined, "error"), [t]);

	// Boxes the page brought to the top of their slide, saved with the next change or once the box is no longer picked.
	// The change gets the source with them saved in, and the source from before them to find its slide by the text it had.
	const raised = useRef(new Map<string, StyleEdit>());
	const withRaised = useCallback((apply: (source: string, before: string) => string | null) => {
		const kept = [...raised.current.values()];
		raised.current.clear();
		return (source: string) => keptRef.current ? null : apply(kept.reduce((next, each) => setSourceAttributes(next, each, { style: each.style }) ?? next, source), source);
	}, []);
	const saveRaised = useCallback(() => {
		if (raised.current.size === 0) return;
		let original = "";
		const apply = withRaised((next) => next === original ? null : next);
		change({
			apply: (source) => {
				original = source;
				return apply(source);
			},
			shown: () => true,
			onPage: true,
			onRefused: () => undefined,
		});
	}, [change, withRaised]);
	const raise = useCallback((edit: StyleEdit) => {
		const earlier = raised.current.get(edit.path);
		raised.current.set(edit.path, earlier && earlier.tag === edit.tag ? { ...edit, style: { ...earlier.style, ...edit.style } } : edit);
	}, []);
	// A page shown afresh, after an undo or a change from elsewhere, no longer has them.
	useEffect(() => raised.current.clear(), [edits.shown]);
	useEffect(() => saveRaised(), [index, saveRaised]);
	const saveRaisedRef = useRef(saveRaised);
	saveRaisedRef.current = saveRaised;
	useEffect(() => () => saveRaisedRef.current(), []);

	const onChange = useCallback((at: number, made: SlideChange) => {
		const shown = slides;
		if (shown?.[at] === undefined) return;
		let show = at;
		change({
			apply: withRaised((source, before) => {
				const found = slideAfter(before, source, shown, at);
				const result = found && changeSlide(source, found.index, found.slide, made);
				if (result) show = result.index;
				return result?.source ?? null;
			}),
			onSaved: () => setPicked(show),
			onRefused: refused,
		});
	}, [change, refused, slides, withRaised]);

	const saveNotes = useCallback(({ before, deck, followed, html, index: at, onLost, onSaved }: SlideNotesSave) => {
		const attempt = (retries: number) => {
			let made: ReturnType<typeof changeSlideNotes> = null;
			let empty = false;
			change({
				rebase: "reload",
				apply: (source) => {
					made = changeSlideNotes(source, deck, at, before(), html);
					empty = readSlideDeck(source) === null;
					return made?.source ?? null;
				},
				shown: () => true,
				onSaved: () => { if (made) onSaved(made.html, made.both); },
				// A file an agent is writing can be without slides for a moment.
				onRefused: () => {
					if (!empty || retries === 0) return onLost(true);
					const release = holdWindowChatDraftRisk("unsaved-artifact-edits");
					window.setTimeout(() => {
						if (followed()) onLost(true);
						else attempt(retries - 1);
						release();
					}, EMPTY_DECK_GRACE_MS / EMPTY_DECK_RETRIES);
				},
				onFailed: () => onLost(false),
			});
		};
		attempt(EMPTY_DECK_RETRIES);
	}, [change]);

	const insert = useCallback((kind: SlideInsert) => {
		const shown = slides;
		if (shown?.[index] === undefined) return;
		let added = "";
		change({
			apply: withRaised((source, before) => {
				const found = slideAfter(before, source, shown, index);
				const result = found && insertOnSlide(source, found.index, found.slide, kind, t("artifacts.slides.tools.text"));
				if (result) added = result.path;
				return result?.source ?? null;
			}),
			onSaved: () => setSelecting({ path: added, typeIn: kind === "text" }),
			onRefused: refused,
		});
	}, [change, index, refused, slides, t, withRaised]);

	const save = useCallback(({ edit, remove }: PageEdit) => {
		const designRefused = () => useUiStore.getState().showGlobalToast(t("canvas.design.errorMissing"), undefined, "error");
		change({
			apply: withRaised((source) => remove
				? removeSourceElement(source, edit)
				: setSourceAttributes(source, edit, { style: edit.style, attributes: edit.src ? { src: edit.src, srcset: null } : undefined })),
			shown: () => !remove,
			onPage: true,
			onRefused: designRefused,
		});
	}, [change, t, withRaised]);

	const stageRef = useRef<HTMLDivElement>(null);
	const [presenting, setPresenting] = useState(false);
	useEffect(() => {
		const onFullscreen = () => setPresenting(document.fullscreenElement !== null && stageRef.current?.contains(document.fullscreenElement) === true);
		document.addEventListener("fullscreenchange", onFullscreen);
		return () => document.removeEventListener("fullscreenchange", onFullscreen);
	}, []);
	const present = useCallback(() => {
		const frame = stageRef.current?.querySelector("iframe");
		if (!frame) return;
		void frame.requestFullscreen?.().then(() => frame.contentWindow?.focus(), () => undefined);
	}, []);
	// Presenting with notes: `second` is the other window, null when it is all on this one.
	const [show, setShow] = useState<{ second: Window | null } | null>(null);
	const endShow = useCallback(() => setShow(null), []);
	const presentWithNotes = (inWindow: boolean) => {
		const second = inWindow ? openPresenterWindow(name) : null;
		if (inWindow && !second) return useUiStore.getState().showGlobalToast(t("artifacts.slides.show.refused"), undefined, "error");
		setShow({ second });
	};
	const [exporting, setExporting] = useState(false);
	// Only the desktop app can print a page to a file.
	const fileUrl = artifactContentUrl(sessionId, path, rawUrl);
	const exportPdf = window.ao ? () => setExporting(true) : undefined;
	const selected = useCallback(() => setSelecting(null), []);
	const swatches = useColorSwatches(content);
	const fonts = useMemo(() => (content === null ? [] : documentFonts(content)), [content]);
	// Notes are not drawn, so a change to them only leaves the pictures alone.
	const pictured = useMemo(() => (content === null ? null : drawnDeck(content)), [content]);
	const add = !readOnly ? () => onChange(index, { kind: "add", title: t("artifacts.slides.sampleTitle"), text: t("artifacts.slides.sampleText") }) : undefined;
	const addLast = !readOnly ? () => onChange(count - 1, { kind: "add", title: t("artifacts.slides.sampleTitle"), text: t("artifacts.slides.sampleText") }) : undefined;
	const deckRef = useRef<HTMLDivElement>(null);
	const [docked, setDocked] = useState(true);
	const hasSlides = Boolean(slides);
	useLayoutEffect(() => {
		const deck = deckRef.current;
		if (!deck) return;
		const measure = () => setDocked(deck.clientWidth >= DOCK_MIN_WIDTH);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(deck);
		return () => observer.disconnect();
	}, [hasSlides]);
	const pictures = useMemo(() => pictured === null ? null : <SlidePictures docked={docked} height={count * (THUMB_HEIGHT + THUMB_GAP)} page={page} source={pictured} />, [count, docked, page, pictured]);

	// The viewer's bar holds the slide tools while slides are shown, or still loading; a page whose slides can't be found keeps its zoom bar.
	const setBarSlides = useArtifactBar()?.setSlides;
	const asSlides = content === null ? !unreadable : slides !== null;
	useLayoutEffect(() => {
		if (!asSlides || !setBarSlides) return;
		setBarSlides(true);
		return () => setBarSlides(false);
	}, [asSlides, setBarSlides]);

	if (content === null && !unreadable) return null;
	if (!slides) {
		return (
			<ArtifactPageTextEditing edits={edits} enabled={!readOnly} toolbarHost={toolbarHost}>
				<ArtifactPageFrame owner={owner} revision={edits.shown} src={page} title={name} />
			</ArtifactPageTextEditing>
		);
	}
	return (
		<div className="flex h-full min-h-0 flex-col" ref={deckRef}>
			<div className="relative min-h-0 flex-1">
				{/* First in the document: comments and find take the first page they meet. */}
				<SlideStage
					count={count}
					editable={!readOnly && !presenting}
					index={index}
					onHistory={readOnly || presenting ? undefined : stepHistory}
					onPick={setPicked}
					onDeselect={saveRaised}
					onRaise={raise}
					onSave={save}
					onSelected={selected}
					selecting={selecting}
					inset={presenting ? 0 : docked ? RAIL_SPACE : GRIP_SPACE}
					stageRef={stageRef}
					swatches={swatches}
					fonts={fonts}
				>
					<ArtifactPageTextEditing edits={edits} enabled={!readOnly && !presenting} managed>
						<StageFrames name={name} owner={owner} page={page} revision={stageRevision} />
					</ArtifactPageTextEditing>
				</SlideStage>
				<SlideRail
					docked={docked}
					index={index}
					onAdd={addLast}
					onChange={readOnly ? undefined : onChange}
					onHistory={readOnly || presenting ? undefined : stepHistory}
					onPick={setPicked}
					pictures={pictures}
					slides={slides}
				/>
				{readOnly ? null : <InsertTools onInsert={insert} />}
			</div>
			<SlideNotes edits={edits} index={index} onPick={setPicked} onSave={readOnly ? undefined : saveNotes} slides={slides} />
			{toolbarHost ? createPortal(<DeckBar onAdd={add} onExport={exportPdf} onPresent={present} onPresentWithNotes={presentWithNotes} />, toolbarHost) : <DeckBar inline onAdd={add} onExport={exportPdf} onPresent={present} onPresentWithNotes={presentWithNotes} />}
			{exporting ? <SlideExportDialog file={fileUrl && content !== null ? { url: fileUrl, content } : null} index={index} name={name} onClose={() => setExporting(false)} page={page} slides={slides} /> : null}
			{show ? <SlidePresenter index={index} onClose={endShow} onPick={setPicked} page={page} revision={stageRevision} second={show.second} slides={slides} title={name} /> : null}
		</div>
	);
}, sameDeckProps);

/** Add slide, Export as PDF and Present, in the viewer's header row; in a row of their own where there is no header. */
function DeckBar({ inline = false, onAdd, onExport, onPresent, onPresentWithNotes }: { inline?: boolean; onAdd?: () => void; onExport?: () => void; onPresent: () => void; onPresentWithNotes: (inWindow: boolean) => void }) {
	const { t } = useTranslation();
	// What presenting focuses must keep the focus the closing menu would give back to its button.
	const presenting = useRef(false);
	const start = (run: () => void) => () => {
		presenting.current = true;
		run();
	};
	return (
		<div aria-label={t("artifacts.slides.tools.tools")} className={cn("flex shrink-0 items-center gap-0.5", inline && "order-first h-10 gap-1 px-2")} role="toolbar">
			{onAdd ? (
				<EditorTool label={t("artifacts.slides.add")} onClick={onAdd} side="bottom" text={t("artifacts.slides.add")}>
					<Plus aria-hidden="true" className="size-icon-sm" />
				</EditorTool>
			) : null}
			{inline ? <span className="flex-1" /> : null}
			{onExport ? (
				<EditorTool label={t("artifacts.slides.pdf.title")} onClick={onExport} side="bottom">
					<Download aria-hidden="true" className="size-icon-sm" />
				</EditorTool>
			) : null}
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<EditorTool label={t("artifacts.slides.tools.present")} menu side="bottom">
						<Play aria-hidden="true" className="size-icon-sm" />
					</EditorTool>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="end"
					data-browser-native-overlay="true"
					onCloseAutoFocus={(event) => {
						if (presenting.current) event.preventDefault();
						presenting.current = false;
					}}
				>
					<DropdownMenuItem onSelect={start(onPresent)}><Maximize2 aria-hidden="true" />{t("artifacts.slides.show.fullscreen")}</DropdownMenuItem>
					<DropdownMenuItem onSelect={start(() => onPresentWithNotes(false))}><Presentation aria-hidden="true" />{t("artifacts.slides.show.presenter")}</DropdownMenuItem>
					<DropdownMenuItem onSelect={start(() => onPresentWithNotes(true))}><Monitor aria-hidden="true" />{t("artifacts.slides.show.window")}</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

/** A frame's shape, drawn at its proportions. */
function FrameShape({ height, width }: { height: string; width: string }) {
	return (
		<span aria-hidden="true" className="flex size-icon-sm items-center justify-center">
			{/* oxlint-disable-next-line shadcn/no-arbitrary-values -- the 1.5px stroke the app's icons draw with */}
			<span className={cn("rounded-xs border-[1.5px] border-current", width, height)} />
		</span>
	);
}

/** A corner rounded by `radius` of the slide's pixels, drawn as one corner of a box. */
function CornerShape({ radius }: { radius: number }) {
	return (
		<span aria-hidden="true" className="flex size-icon-sm items-end justify-start">
			{/* oxlint-disable-next-line shadcn/no-arbitrary-values, shadcn/no-inline-styles -- the icons' 1.5px stroke, rounded as much as the corner being picked */}
			<span className="size-3 border-t-[1.5px] border-l-[1.5px] border-current" style={{ borderTopLeftRadius: Math.min(12, radius / 4) }} />
		</span>
	);
}

/** What can be put on a slide, at the start of the viewer's bottom bar. */
function InsertTools({ onInsert }: { onInsert: (kind: SlideInsert) => void }) {
	const { t } = useTranslation();
	const bar = useArtifactBar();
	if (!bar?.start) return null;
	const icon = "size-icon-sm";
	return createPortal(
		<>
			<EditorTool label={t("artifacts.slides.tools.text")} onClick={() => onInsert("text")}><Type aria-hidden="true" className={icon} /></EditorTool>
			<IconChoice<SlideInsert>
				label={t("artifacts.slides.tools.shapes")}
				onPick={onInsert}
				options={[
					{ value: "rectangle", icon: <Square aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.rectangle") },
					{ value: "ellipse", icon: <Circle aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.ellipse") },
					{ value: "line", icon: <Minus aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.line") },
				]}
				trigger={<Shapes aria-hidden="true" className={icon} />}
			/>
			<EditorTool label={t("artifacts.slides.tools.table")} onClick={() => onInsert("table")}><Table2 aria-hidden="true" className={icon} /></EditorTool>
			<IconChoice<SlideInsert>
				label={t("artifacts.slides.tools.frame")}
				onPick={onInsert}
				options={[
					{ value: "frame-wide", icon: <FrameShape height="h-2.5" width="w-4" />, label: t("artifacts.slides.tools.frameWide") },
					{ value: "frame-square", icon: <FrameShape height="h-3" width="w-3" />, label: t("artifacts.slides.tools.frameSquare") },
					{ value: "frame-tall", icon: <FrameShape height="h-4" width="w-2.5" />, label: t("artifacts.slides.tools.frameTall") },
				]}
				trigger={<Frame aria-hidden="true" className={icon} />}
			/>
		</>,
		bar.start,
	);
}

type StyleChange = (style: DesignStyle, change?: ColorChange) => void;

/** A computed colour as the picker takes it: none when nothing shows. */
const shownColor = (css: string | undefined) => (!css || /^(transparent|rgba\(0, 0, 0, 0\))$/.test(css) ? null : css);

/** The picked box's own tools: its text's look, or its picture and corners. A move or resize leaves them alone. */
const PickedTools = memo(function PickedTools({ fonts, onPicture, onRevert, onStyle, picked, swatches }: {
	fonts: readonly string[];
	onPicture: (src: string, selector: string) => void;
	onRevert: () => void;
	onStyle: StyleChange;
	picked: Picked;
	swatches: readonly ColorSwatch[];
}) {
	const { t } = useTranslation();
	const fileRef = useRef<HTMLInputElement>(null);
	const icon = "size-icon-sm";
	const radius = pxNumber(picked.style["border-radius"]) ?? 0;
	const corners = (
		<IconChoice
			label={t("artifacts.slides.tools.cornerRadius")}
			onPick={(value) => onStyle({ "border-radius": `${value}px` })}
			options={RADII.map((each) => ({ value: String(each), icon: <CornerShape radius={each} />, label: t("artifacts.slides.tools.cornerSize", { size: each }) }))}
			trigger={<SquareRoundCorner aria-hidden="true" className={icon} />}
			value={String(radius)}
		/>
	);
	const fill = (
		<ColorButton
			clearable
			label={t("canvas.design.fill")}
			onCancel={onRevert}
			onChange={(css, change) => onStyle({ "background-color": css || "transparent" }, change)}
			swatches={swatches}
			value={shownColor(picked.style["background-color"])}
		/>
	);
	const opacity = Math.round((Number.parseFloat(picked.style.opacity ?? "1") || 0) * 100);
	const fade = (
		<NumberField
			className="w-14"
			label={t("artifacts.slides.tools.opacity")}
			max={100}
			min={0}
			onChange={(percent, change) => onStyle({ opacity: percent === 100 ? "" : String(percent / 100) }, change)}
			unit="%"
			value={opacity}
		/>
	);
	const strokeWidth = picked.style["border-style"] === "none" ? 0 : pxNumber(picked.style["border-width"]) ?? 0;
	const stroke = (
		<>
			<ColorButton
				clearable
				label={t("artifacts.slides.tools.stroke")}
				onCancel={onRevert}
				onChange={(css, change) => onStyle(css ? { "border-color": css, "border-style": "solid", ...(strokeWidth ? {} : { "border-width": "4px" }) } : { "border-style": "none" }, change)}
				swatches={swatches}
				value={strokeWidth ? shownColor(picked.style["border-color"]) : null}
			/>
			<NumberField
				className="w-10"
				label={t("artifacts.slides.tools.strokeWidth")}
				max={MAX_STROKE}
				min={0}
				onChange={(width, change) => onStyle(width ? { "border-width": `${width}px`, "border-style": "solid" } : { "border-style": "none" }, change)}
				value={strokeWidth}
			/>
		</>
	);
	// An ellipse is round by its own 50%: corners would square it off.
	const round = picked.style["border-radius"]?.includes("%") ?? false;
	if (picked.kind === "image") {
		const fit = picked.style["object-fit"] === "contain" ? "contain" : picked.style["object-fit"] === "fill" ? "fill" : "cover";
		return (
			<>
				{picked.tag === "img" ? (
					<>
						<EditorTool label={t("artifacts.slides.tools.replaceImage")} onClick={() => fileRef.current?.click()}><Image aria-hidden="true" className={icon} /></EditorTool>
						<input
							accept="image/*"
							aria-hidden="true"
							className="hidden"
							onChange={(event) => {
								const file = event.target.files?.[0];
								event.target.value = "";
								if (!file) return;
								const { selector } = picked;
								const reader = new FileReader();
								reader.onload = () => { if (typeof reader.result === "string") onPicture(reader.result, selector); };
								reader.readAsDataURL(file);
							}}
							ref={fileRef}
							tabIndex={-1}
							type="file"
						/>
					</>
				) : null}
				{picked.tag === "img" || picked.tag === "video" ? (
					<IconChoice
						label={t("artifacts.slides.tools.fit")}
						onPick={(value) => onStyle({ "object-fit": value })}
						options={[
							{ value: "cover", icon: <Image aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.fitCover") },
							{ value: "contain", icon: <Minimize2 aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.fitContain") },
							{ value: "fill", icon: <Maximize2 aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.fitStretch") },
						]}
						value={fit}
					/>
				) : null}
				{corners}
				<EditorToolDivider />
				{fade}
			</>
		);
	}
	if (picked.kind === "box") {
		return (
			<>
				{fill}
				<EditorToolDivider />
				{stroke}
				{round ? null : <><EditorToolDivider />{corners}</>}
				<EditorToolDivider />
				{fade}
			</>
		);
	}
	const bold = Number(picked.style["font-weight"] ?? "400") >= 600;
	const italic = picked.style["font-style"] === "italic";
	const underline = (picked.style["text-decoration-line"] ?? "").includes("underline");
	const align = picked.style["text-align"] ?? "";
	return (
		<>
			<FontPicker label={t("canvas.design.font")} onPick={(family) => onStyle({ "font-family": family })} used={fonts} value={picked.style["font-family"] ?? ""} />
			<NumberField
				className="w-12"
				label={t("canvas.design.size")}
				max={MAX_FONT_SIZE}
				min={MIN_FONT_SIZE}
				onChange={(size, change) => onStyle({ "font-size": `${size}px` }, change)}
				value={pxNumber(picked.style["font-size"])}
			/>
			<EditorToolDivider />
			<EditorTool label={t("artifacts.slides.tools.bold")} onClick={() => onStyle({ "font-weight": bold ? "400" : "700" })} pressed={bold}><Bold aria-hidden="true" className={icon} /></EditorTool>
			<EditorTool label={t("artifacts.slides.tools.italic")} onClick={() => onStyle({ "font-style": italic ? "normal" : "italic" })} pressed={italic}><Italic aria-hidden="true" className={icon} /></EditorTool>
			<EditorTool label={t("artifacts.slides.tools.underline")} onClick={() => onStyle({ "text-decoration-line": underline ? "none" : "underline" })} pressed={underline}><Underline aria-hidden="true" className={icon} /></EditorTool>
			<ColorButton
				label={t("canvas.design.textColor")}
				onCancel={onRevert}
				onChange={(css, change) => onStyle({ color: css }, change)}
				swatches={swatches}
				value={shownColor(picked.style.color)}
			/>
			{fill}
			<EditorToolDivider />
			<IconChoice
				label={t("artifacts.slides.tools.align")}
				onPick={(value) => onStyle({ "text-align": value })}
				options={[
					{ value: "left", icon: <TextAlignStart aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.alignLeft") },
					{ value: "center", icon: <TextAlignCenter aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.alignCenter") },
					{ value: "right", icon: <TextAlignEnd aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.alignRight") },
					{ value: "justify", icon: <TextAlignJustify aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.alignJustify") },
				]}
				value={align === "end" ? "right" : align === "start" ? "left" : align || "left"}
			/>
		</>
	);
}, (before, after) => before.onPicture === after.onPicture && before.onStyle === after.onStyle && before.onRevert === after.onRevert
	&& before.swatches === after.swatches && before.fonts === after.fonts
	&& before.picked.kind === after.picked.kind && before.picked.tag === after.picked.tag && before.picked.selector === after.picked.selector
	&& DESIGN_PROPS.every((prop) => before.picked.style[prop] === after.picked.style[prop]));

/** The picked box on the slide: its corners to resize it while it is not being typed in, and its tools above it. */
function PickedOverlay({ fonts, frame, onPicture, onResize, onRevert, onStyle, picked, stage, swatches }: {
	fonts: readonly string[];
	frame: HTMLIFrameElement;
	onPicture: (src: string, selector: string) => void;
	onResize: (handle: Handle, dx: number, dy: number, done: boolean) => void;
	onRevert: () => void;
	onStyle: StyleChange;
	picked: Picked;
	stage: HTMLElement;
	swatches: readonly ColorSwatch[];
}) {
	const { t } = useTranslation();
	const toolbarRef = useRef<HTMLDivElement>(null);
	const stageRect = stage.getBoundingClientRect();
	const frameRect = frame.getBoundingClientRect();
	// oxlint-disable-next-line shadcn/no-inline-styles -- the selection follows the picked box, measured on the slide
	const box = { left: frameRect.left - stageRect.left + picked.rect.x, top: frameRect.top - stageRect.top + picked.rect.y, width: picked.rect.width, height: picked.rect.height };
	useLayoutEffect(() => {
		const toolbar = toolbarRef.current;
		if (!toolbar) return;
		const { width, height } = toolbar.getBoundingClientRect();
		const above = box.top - height - TOOLBAR_GAP;
		toolbar.style.top = `${above >= TOOLBAR_GAP ? above : box.top + box.height + TOOLBAR_GAP}px`;
		toolbar.style.left = `${Math.max(TOOLBAR_GAP, Math.min(box.left, stageRect.width - width - TOOLBAR_GAP))}px`;
	});
	return (
		<>
			<SelectionBox className="z-10" edges={picked.kind === "text" ? TEXT_EDGES : undefined} onResize={picked.editing ? undefined : onResize} style={box} />
			<div
				aria-label={t(picked.kind === "text" ? "artifacts.slides.tools.textTools" : picked.kind === "image" ? "artifacts.slides.tools.imageTools" : "artifacts.slides.tools.boxTools")}
				className={cn("slide-deck__tools absolute z-20 flex items-center gap-0.5 rounded-(--radius-overlay) p-1", floatingSurface)}
				onMouseDown={(event) => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); }}
				ref={toolbarRef}
				role="toolbar"
			>
				<PickedTools fonts={fonts} onPicture={onPicture} onRevert={onRevert} onStyle={onStyle} picked={picked} swatches={swatches} />
			</div>
		</>
	);
}

/** The page showing one slide, told which, and what is picked on it; what is done to it there is saved. */
function SlideStage({ children, count, editable, fonts, index, inset, onDeselect, onHistory, onPick, onRaise, onSave, onSelected, selecting, stageRef, swatches }: {
	children: ReactNode;
	fonts: readonly string[];
	count: number;
	editable: boolean;
	index: number;
	/** How far from the left the slide fits, beside the rail floating over the stage. */
	inset: number;
	onDeselect: () => void;
	onHistory?: (redo: boolean) => void;
	onPick: (index: number) => void;
	onRaise: (edit: StyleEdit) => void;
	onSave: (edit: PageEdit) => void;
	onSelected: () => void;
	selecting: Selecting | null;
	stageRef: RefObject<HTMLDivElement | null>;
	swatches: readonly ColorSwatch[];
}) {
	const { t } = useTranslation();
	const frame = useFrameIn(stageRef);
	const flips = useThemeFlips();
	const commenting = useArtifactCommentsStore((state) => state.pickingFor !== null);
	const edit = editable && !commenting;
	const [picked, setPicked] = useState<Picked | null>(null);
	const pickedRef = useRef(picked);
	pickedRef.current = picked;
	const [, setLayout] = useState(0);
	useEffect(() => setPicked(null), [frame, index]);
	useEffect(() => {
		const onResize = () => setLayout((n) => n + 1);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	const post = useCallback((deck: object) => {
		frame?.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { deck } }, "*");
	}, [frame]);

	// A change held on screen while a slider or key is down; it is saved once, when let go.
	const pending = useRef<DesignEdit | null>(null);
	const flush = useCallback(() => {
		const next = pending.current;
		pending.current = null;
		if (next) onSave({ edit: next, remove: false });
	}, [onSave]);
	useEffect(() => flush, [flush]);
	const restyle = useCallback((change: { style?: DesignStyle; src?: string }, commit: boolean) => {
		const shown = pickedRef.current;
		if (!shown) return;
		post({ style: change.style, src: change.src, preview: !commit });
		if (pending.current && pending.current.path !== shown.selector) flush();
		pending.current = mergeDesignEdits(pending.current, { path: shown.selector, tag: shown.tag, style: change.style ?? {}, src: change.src });
		if (commit) flush();
	}, [flush, post]);
	const revert = useCallback(() => {
		pending.current = null;
		post({ revert: true });
	}, [post]);

	useEffect(() => {
		if (!frame) return;
		const send = () => post({ index, edit, inset, accent: noteBridgeTheme().accent, background: colorBehind(frame), ...(selecting ? { select: selecting.path, typeIn: selecting.typeIn } : {}) });
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow || !event.data || typeof event.data !== "object") return;
			const { jsonrpc, method, params } = event.data as Record<string, unknown>;
			if (jsonrpc !== "2.0") return;
			if (method === "ao/deckReady") return send();
			const values = (params ?? {}) as Record<string, unknown>;
			if (method === "ao/deckSelect") {
				const next = edit ? readPicked(values) : null;
				if (pending.current && pending.current.path !== next?.selector) flush();
				if (next && selecting && next.selector === selecting.path) {
					onSelected();
					frame.contentWindow?.focus();
				}
				if (!next) onDeselect();
				return setPicked(next);
			}
			if (method === "ao/deckRaise") {
				const raised = edit ? readStyleEdit(values) : null;
				if (raised) onRaise(raised);
				return;
			}
			if (method === "ao/deckEdit") {
				const made = edit ? readPageEdit(values) : null;
				if (!made) return;
				flush();
				return onSave(made);
			}
			if (method !== "ao/deckKey") return;
			const { action, index: wanted } = values;
			if (action === "next") onPick(Math.min(index + 1, count - 1));
			else if (action === "previous") onPick(Math.max(index - 1, 0));
			else if (action === "show" && Number.isSafeInteger(wanted)) onPick(Math.max(0, Math.min(wanted as number, count - 1)));
			else if (action === "undo" || action === "redo") onHistory?.(action === "redo");
		};
		send();
		frame.addEventListener("load", send);
		window.addEventListener("message", onMessage);
		return () => {
			frame.removeEventListener("load", send);
			window.removeEventListener("message", onMessage);
		};
	}, [count, edit, flush, frame, index, inset, onDeselect, onHistory, onPick, onRaise, onSave, onSelected, post, selecting]);
	// The page paints what is around its slide in the colour behind it: again when the theme flips, and full screen, where that is its backdrop.
	useEffect(() => {
		if (!frame) return;
		const paint = () => post({ background: colorBehind(frame) });
		if (flips > 0) paint();
		document.addEventListener("fullscreenchange", paint);
		return () => document.removeEventListener("fullscreenchange", paint);
	}, [flips, frame, post]);
	useEffect(() => {
		if (!edit) onDeselect();
	}, [edit, onDeselect]);

	const styleBox = useCallback<StyleChange>((style, change) => restyle({ style }, change?.commit ?? true), [restyle]);
	const replacePicture = useCallback((src: string, selector: string) => {
		// Another element was picked while the file was read.
		if (pickedRef.current?.selector !== selector) return useUiStore.getState().showGlobalToast(t("artifacts.slides.changed"), undefined, "error");
		restyle({ src }, true);
	}, [restyle, t]);
	const resizeBox = useCallback((handle: Handle, dx: number, dy: number, done: boolean) => post({ resize: { handle, dx, dy, done } }), [post]);
	const shown = edit ? picked : null;
	return (
		<div className="absolute inset-0" ref={stageRef}>
			{/* The slide's page spans the stage under the rail, and fits the slide beside it. */}
			<div className="absolute inset-0">{children}</div>
			{shown && frame && stageRef.current ? (
				<PickedOverlay
					fonts={fonts}
					frame={frame}
					onPicture={replacePicture}
					onResize={resizeBox}
					onRevert={revert}
					onStyle={styleBox}
					picked={shown}
					stage={stageRef.current}
					swatches={swatches}
				/>
			) : null}
		</div>
	);
}

/** Counts flips of the app's theme (data-theme, data-style-theme and class on <html>), so what is painted in its colours can be painted again. */
function useThemeFlips(): number {
	const [flips, setFlips] = useState(0);
	useEffect(() => {
		const observer = new MutationObserver(() => setFlips((n) => n + 1));
		observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-style-theme", "class"] });
		return () => observer.disconnect();
	}, []);
	return flips;
}

/** The slide's page. A new revision loads under the one shown, which stays until the new one has drawn its slide. */
function StageFrames({ name, owner, page, revision }: { name: string; owner?: ArtifactFrameOwner; page: string; revision: string }) {
	const [revisions, setRevisions] = useState([revision]);
	if (revisions.at(-1) !== revision) setRevisions([revisions[0]!, revision]);
	const slotsRef = useRef<HTMLDivElement>(null);
	const loading = revisions.length > 1;
	useEffect(() => {
		if (!loading) return;
		const settle = () => {
			const newest = slotsRef.current?.querySelector("iframe");
			const focused = document.activeElement;
			if (newest && focused !== newest && focused instanceof HTMLIFrameElement && slotsRef.current?.contains(focused)) newest.contentWindow?.focus();
			setRevisions((shown) => shown.slice(-1));
		};
		const onMessage = (event: MessageEvent) => {
			const newest = slotsRef.current?.querySelector("iframe");
			if (newest && event.source === newest.contentWindow && (event.data as { method?: unknown } | null)?.method === "ao/deckDrawn") settle();
		};
		window.addEventListener("message", onMessage);
		const timeout = window.setTimeout(settle, STAGE_SWAP_TIMEOUT_MS);
		return () => {
			window.removeEventListener("message", onMessage);
			window.clearTimeout(timeout);
		};
	}, [loading, revisions]);
	const src = deckPage(page, { mode: "stage" });
	return (
		<div className="absolute inset-0 isolate" data-slide-stage="" ref={slotsRef}>
			{[...revisions].reverse().map((each, i) => (
				<div className={cn("absolute inset-0", i > 0 && "pointer-events-none z-10")} key={each}>
					<ArtifactPageFrame owner={owner} revision={each} src={src} title={name} />
				</div>
			))}
		</div>
	);
}

/** Every slide small, in one page. The new page loads under the one shown, which stays until the new one has painted. */
function SlidePictures({ docked, height, page, source }: { docked: boolean; height: number; page: string; source: string }) {
	const holderRef = useRef<HTMLDivElement>(null);
	const flips = useThemeFlips();
	// Around and between the slides the page paints what the rail is drawn on: its panel while it floats, the stage's page while docked. It
	// loads again when that changes.
	const [background, setBackground] = useState("");
	useLayoutEffect(() => {
		const holder = holderRef.current;
		const rail = holder?.closest("nav");
		const under = rail?.querySelector("[data-slide-rail-surface]") ?? rail?.parentElement?.querySelector("[data-slide-stage] iframe") ?? holder;
		if (under) setBackground(colorBehind(under));
	}, [docked, flips]);
	const [pages, setPages] = useState<{ id: number; source: string; background: string }[]>([]);
	const newest = pages.at(-1);
	if (background && (newest?.source !== source || newest.background !== background)) {
		setPages(newest ? [pages[0]!, { id: newest.id + 1, source, background }] : [{ id: 0, source, background }]);
	}
	return (
		<div aria-hidden="true" className="pointer-events-none absolute inset-0 isolate" ref={holderRef}>
			{pages.map(({ id, background: painted }) => (
				<iframe
					className={cn("absolute top-0 left-0 border-0", id === pages[0]!.id && "z-10")}
					height={height}
					key={id}
					onLoad={() => requestAnimationFrame(() => requestAnimationFrame(() => setPages((shown) => shown.filter((each) => each.id >= id))))}
					sandbox="allow-scripts allow-same-origin"
					src={deckPage(page, { mode: "rail", width: THUMB_WIDTH, gap: THUMB_GAP, radius: THUMB_RADIUS, background: painted })}
					tabIndex={-1}
					title=""
					width={THUMB_WIDTH}
				/>
			))}
		</div>
	);
}

const slideId = (index: number) => `slide-${index}`;

const SlideRail = memo(function SlideRail({ docked, index, onAdd, onChange, onHistory, onPick, pictures, slides }: {
	docked: boolean;
	index: number;
	/** Adds a slide after the last; the rail scrolls to it and focuses it. */
	onAdd?: () => void;
	onChange?: (index: number, change: SlideChange) => void;
	onHistory?: (redo: boolean) => void;
	onPick: (index: number) => void;
	pictures: ReactNode;
	slides: string[];
}) {
	const { t } = useTranslation();
	const listRef = useRef<HTMLOListElement>(null);
	const addRef = useRef<HTMLButtonElement>(null);
	const navRef = useRef<HTMLElement>(null);
	const ticksRef = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState(false);
	// Each slide's mark, its size and where it sits: in the grip (closed) or spread a little apart from its middle (open).
	const [geometry, setGeometry] = useState<{ width: number; height: number; rows: { open: string; closed: string }[] }>();
	const measure = useCallback(() => {
		const nav = navRef.current;
		const marks = Array.from(ticksRef.current?.children ?? [], (mark) => mark.getBoundingClientRect());
		if (!nav || marks.length === 0) return undefined;
		const area = nav.getBoundingClientRect();
		const { width, height } = marks[0]!;
		const middle = (marks[0]!.top + marks.at(-1)!.bottom) / 2 - area.top;
		const count = slides.length;
		const rows = Array.from({ length: count }, (_, i) => {
			const mark = marks[count > marks.length ? Math.round((i * (marks.length - 1)) / (count - 1)) : i]!;
			const x = mark.left - area.left;
			const y = mark.top - area.top;
			return {
				open: `translate(${x}px, ${middle + (y + height / 2 - middle) * RAIL_SPREAD - height / 2}px)`,
				closed: `translate(${x}px, ${y}px)`,
			};
		});
		return { width, height, rows };
	}, [slides.length]);
	const remeasure = useCallback(() => setGeometry(measure()), [measure]);
	const closeTimer = useRef<number | undefined>(undefined);
	const show = useCallback(() => {
		window.clearTimeout(closeTimer.current);
		setOpen(true);
	}, []);
	const hide = useCallback(() => {
		window.clearTimeout(closeTimer.current);
		closeTimer.current = window.setTimeout(() => {
			remeasure();
			setOpen(false);
		}, RAIL_CLOSE_DELAY_MS);
	}, [remeasure]);
	useEffect(() => () => window.clearTimeout(closeTimer.current), []);
	// Only opening and closing move: a new layout or size shows at once, from its first render until two frames after the last change.
	const [still, setStill] = useState(true);
	const [layout, setLayout] = useState(docked);
	if (layout !== docked) {
		setLayout(docked);
		setStill(true);
	}
	useEffect(() => {
		if (!still) return;
		let next = 0;
		const first = requestAnimationFrame(() => { next = requestAnimationFrame(() => setStill(false)); });
		return () => {
			cancelAnimationFrame(first);
			cancelAnimationFrame(next);
		};
	}, [geometry, layout, still]);
	useLayoutEffect(() => {
		const nav = navRef.current;
		if (docked || !nav) return;
		remeasure();
		const observer = new ResizeObserver(() => {
			setStill(true);
			remeasure();
		});
		observer.observe(nav);
		return () => observer.disconnect();
	}, [docked, remeasure]);
	const shown = docked || open;
	const moving = (property: string) => (still ? undefined : cn(property, "motion-reduce:transition-none duration-(--duration-fast)", open ? "ease-out" : "ease-in-out"));
	// The card's pictures, numbers and surface fade in place, over the marks spreading under it.
	const fading = docked ? undefined : cn(moving("transition-opacity"), !open && "opacity-0");
	const sensors = useReorderSensors();
	const clickGuard = usePostDragClickGuard();
	const ids = useMemo(() => slides.map((_, i) => slideId(i)), [slides]);
	const order = useCallback((active: Active, over: Over) => {
		const from = ids.indexOf(String(active.id));
		const to = ids.indexOf(String(over.id));
		return from < 0 || to < 0 ? null : { ids, next: arrayMove(ids, from, to) };
	}, [ids]);
	const onDragEnd = ({ active, over }: DragEndEvent) => {
		clickGuard.markDragEnded(String(active.id));
		const from = ids.indexOf(String(active.id));
		const to = over ? ids.indexOf(String(over.id)) : -1;
		if (from >= 0 && to >= 0 && from !== to) onChange?.(from, { kind: "move", by: to - from });
	};

	useEffect(() => {
		const list = listRef.current;
		const item = list?.children[index]?.querySelector<HTMLElement>("[data-slide-item]");
		item?.scrollIntoView?.({ block: "nearest" });
		if (item && item !== document.activeElement && (list?.contains(document.activeElement) || document.activeElement === addRef.current)) item.focus({ preventScroll: true });
	}, [index, slides.length]);

	const onKeyDown = (event: KeyboardEvent, at: number) => {
		const command = event.metaKey || event.ctrlKey;
		const step = /^Arrow(Down|Right)$/.test(event.key) ? 1 : /^Arrow(Up|Left)$/.test(event.key) ? -1 : 0;
		if (!command && step) {
			const next = Math.max(0, Math.min(at + step, slides.length - 1));
			// Before the rail redraws: focus moved after it would lay the whole window out again.
			listRef.current?.children[next]?.querySelector<HTMLElement>("[data-slide-item]")?.focus({ preventScroll: true });
			onPick(next);
		}
		else if (!command && onChange && slides.length > 1 && (event.key === "Delete" || event.key === "Backspace")) onChange(at, { kind: "delete" });
		else if (command && onChange && /^d$/i.test(event.key)) onChange(at, { kind: "duplicate" });
		else if (command && onHistory && /^[zy]$/i.test(event.key)) onHistory(event.shiftKey || /y/i.test(event.key));
		else return;
		event.preventDefault();
		event.stopPropagation();
	};

	return (
		<nav aria-label={t("artifacts.slides.list")} className={cn("pointer-events-none absolute inset-y-2 left-2 z-10 flex flex-col", docked ? "justify-start" : "justify-center")} ref={navRef}>
			{docked || !open ? null : (
				<div aria-hidden="true" className="pointer-events-auto absolute -inset-y-2 -left-2 w-8" onPointerEnter={show} onPointerLeave={hide} />
			)}
			{docked ? null : (
				<SlideGrip count={slides.length} label={t("artifacts.slides.list")} onPointerEnter={show} onPointerLeave={hide} onOpen={show} open={open} ticksRef={ticksRef} />
			)}
			{/* The grip's marks, one a slide, keep their size: opening, they spread a little apart under the card fading in;
			    closing, they draw back together into the grip as it fades. */}
			{docked || !geometry ? null : (
				<div aria-hidden="true" className="pointer-events-none absolute inset-0">
					{geometry.rows.map((row, i) => (
						<span
							className={cn("absolute top-0 left-0 rounded-full bg-current", moving("transition-transform"), i === index ? "text-foreground" : "text-muted-foreground")}
							key={slideId(i)}
							// oxlint-disable-next-line shadcn/no-inline-styles -- each mark sized and moved to its slide's place as the rail opens
							style={{ width: geometry.width, height: geometry.height, transform: open ? row.open : row.closed }}
						/>
					))}
				</div>
			)}
			{/* Beside the slide when there is room; otherwise over it, from the grip at the edge. */}
			<div
				className={cn(
					"relative flex min-h-0 flex-col",
					!docked && cn(moving("transition-[transform,visibility]"), !open && "invisible"),
					shown && "pointer-events-auto",
				)}
				onBlur={docked ? undefined : (event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hide(); }}
				onKeyDownCapture={docked ? undefined : (event) => { if (event.key === "Escape") setOpen(false); }}
				onFocus={docked ? undefined : show}
				onPointerEnter={docked ? undefined : show}
				onPointerLeave={docked ? undefined : hide}
				// oxlint-disable-next-line shadcn/no-inline-styles -- the floating rail unfolds from its grip
				style={docked ? undefined : { transformOrigin: "0 50%", transform: open ? "none" : `scale(${RAIL_FOLDED})` }}
			>
				{/* oxlint-disable-next-line shadcn/no-inline-styles -- the floating rail's corner, concentric with the slide outlines inside it */}
				{docked ? null : <div aria-hidden="true" className={cn("pointer-events-none absolute inset-0", floatingSurface, fading)} data-slide-rail-surface="" style={{ borderRadius: RAIL_RADIUS }} />}
				<div className="relative min-h-0 overflow-y-auto p-3">
					<DndContext collisionDetection={closestCenter} id="slide-reorder" onDragEnd={onDragEnd} sensors={sensors}>
						<SortableDropLine order={order} />
						<SortableContext items={ids} strategy={verticalListSortingStrategy}>
							<div className="flex gap-2">
								{/* oxlint-disable-next-line shadcn/no-inline-styles -- the rail's slide size and gap, which the slide pictures are drawn at too */}
								<div aria-hidden="true" className={cn("flex w-4 flex-col text-right text-caption text-muted-foreground tabular-nums", fading)} style={{ gap: THUMB_GAP }}>
									{/* oxlint-disable-next-line shadcn/no-inline-styles -- the rail's slide size and gap, which the slide pictures are drawn at too */}
									{ids.map((id, i) => <span className={cn("shrink-0", i === index && "text-foreground")} key={id} style={{ height: THUMB_HEIGHT }}>{i + 1}</span>)}
								</div>
								{/* oxlint-disable-next-line shadcn/no-inline-styles -- the rail's slide size and gap, which the slide pictures are drawn at too */}
								<div className="relative shrink-0" style={{ width: THUMB_WIDTH }}>
									<div className={cn("absolute inset-0", fading)}>{pictures}</div>
									{/* oxlint-disable-next-line shadcn/no-inline-styles -- the rail's slide size and gap, which the slide pictures are drawn at too */}
									<ol className={cn("relative flex flex-col", fading)} ref={listRef} style={{ gap: THUMB_GAP }}>
										{ids.map((id, i) => (
											<SlideItem
												count={slides.length}
												id={id}
												index={i}
												key={id}
												onChange={onChange && ((made) => onChange(i, made))}
												onClick={() => { if (!clickGuard.consumeClick(id)) onPick(i); }}
												onKeyDown={(event) => onKeyDown(event, i)}
												onPress={() => onPick(i)}
												picked={i === index}
											/>
										))}
									</ol>
								</div>
							</div>
						</SortableContext>
					</DndContext>
				</div>
				{onAdd ? (
					<div className={cn("relative pr-3 pb-3 pl-9", fading)}>
						{/* oxlint-disable-next-line shadcn/no-restyle, shadcn/no-inline-styles -- as wide as a slide in the rail, with the toolbar's icon gap */}
						<Button className="gap-1" onClick={onAdd} ref={addRef} size="sm" style={{ width: THUMB_WIDTH }} type="button" variant="ghost">
							<Plus aria-hidden="true" className="size-icon-sm" />
							{t("artifacts.slides.add")}
						</Button>
					</div>
				) : null}
			</div>
		</nav>
	);
});

/** The closed rail at the stage's edge: a mark per slide, the shown one brighter. Hover or press it for the slides. */
function SlideGrip({ count, label, onOpen, onPointerEnter, onPointerLeave, open, ticksRef }: {
	count: number;
	label: string;
	onOpen: () => void;
	onPointerEnter: () => void;
	onPointerLeave: () => void;
	open: boolean;
	ticksRef: RefObject<HTMLDivElement | null>;
}) {
	const ticks = Math.min(count, MAX_GRIP_TICKS);
	const arrow = cn("size-icon-xs transition-opacity duration-(--duration-fast) motion-reduce:transition-none", open ? "opacity-0 ease-out" : "ease-in-out");
	return (
		<Pressable
			aria-expanded={open}
			aria-label={label}
			className="pointer-events-auto absolute top-1/2 left-0 flex -translate-y-1/2 flex-col items-center gap-3 rounded-md px-1 py-1 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
			onClick={onOpen}
			onPointerEnter={onPointerEnter}
			onPointerLeave={onPointerLeave}
			type="button"
		>
			<ChevronUp aria-hidden="true" className={arrow} />
			{/* Where the marks sit closed; the rail draws them, so they can move out to their slides. */}
			<div aria-hidden="true" className="invisible flex flex-col items-center gap-1.5" ref={ticksRef}>
				{Array.from({ length: ticks }, (_, i) => <span className="h-0.5 w-2" key={i} />)}
			</div>
			<ChevronDown aria-hidden="true" className={arrow} />
		</Pressable>
	);
}

function SlideItem({ count, id, index, onChange, onClick, onKeyDown, onPress, picked }: {
	count: number;
	id: string;
	index: number;
	onChange?: (change: SlideChange) => void;
	onClick: () => void;
	onKeyDown: (event: KeyboardEvent) => void;
	onPress: () => void;
	picked: boolean;
}) {
	const { t } = useTranslation();
	const { attributes, isDragging, listeners, setActivatorNodeRef, setNodeRef } = useSortable({ animateLayoutChanges: noLayoutAnimation, disabled: !onChange, id });
	const actions = [
		{ key: "duplicate", label: t("artifacts.slides.duplicate"), change: { kind: "duplicate" } as const, disabled: false },
		{ key: "up", label: t("artifacts.slides.moveUp"), change: { kind: "move", by: -1 } as const, disabled: index === 0 },
		{ key: "down", label: t("artifacts.slides.moveDown"), change: { kind: "move", by: 1 } as const, disabled: index === count - 1 },
		{ key: "delete", label: t("artifacts.slides.delete"), change: { kind: "delete" } as const, disabled: count === 1 },
	];
	const items = (Item: typeof ContextMenuItem | typeof DropdownMenuItem) => actions.map(({ key, label, change, disabled }) => (
		<Item disabled={disabled} key={key} onSelect={() => onChange?.(change)}>{label}</Item>
	));
	const slide = (
		<Pressable
			{...(onChange ? { ...attributes, ...listeners } : {})}
			aria-current={picked ? "true" : undefined}
			aria-label={t("artifacts.slides.item", { number: index + 1 })}
			className={cn("absolute inset-0 rounded-xs border", picked ? "border-transparent" : "border-border group-hover:border-transparent")}
			data-slide-item=""
			onClick={onClick}
			onPointerDown={(event) => {
				if (onChange) listeners?.onPointerDown?.(event);
				if (event.button === 0) onPress();
			}}
			onKeyDown={(event) => {
				listeners?.onKeyDown?.(event);
				if (!isDragging && !event.defaultPrevented) onKeyDown(event);
			}}
			ref={setActivatorNodeRef}
		/>
	);
	return (
		// oxlint-disable-next-line shadcn/no-inline-styles -- the rail's slide size and gap, which the slide pictures are drawn at too
		<li className={cn("group relative shrink-0", isDragging && "opacity-50")} ref={setNodeRef} style={{ height: THUMB_HEIGHT }}>
			<span
				aria-hidden="true"
				className={cn("pointer-events-none absolute -inset-0.5 border-2", picked ? "border-logo-accent" : "border-transparent group-hover:border-foreground/25")}
				// oxlint-disable-next-line shadcn/no-inline-styles -- the outline's corner, concentric with the slide picture's
				style={{ borderRadius: OUTLINE_RADIUS }}
			/>
			{onChange ? (
				<>
					<ContextMenu>
						<ContextMenuTrigger asChild>{slide}</ContextMenuTrigger>
						<ContextMenuContent data-browser-native-overlay="true">{items(ContextMenuItem)}</ContextMenuContent>
					</ContextMenu>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								aria-label={t("artifacts.slides.actions", { number: index + 1 })}
								// oxlint-disable-next-line shadcn/no-restyle -- the slide's actions show on hover, focus or while open, like the sidebar's row actions
								className="absolute top-1 right-1 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible-in-group:opacity-100 data-[state=open]:opacity-100"
								size="icon-xs"
								type="button"
								variant="secondary"
							>
								<MoreHorizontal aria-hidden="true" className="size-icon-sm" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="start" data-browser-native-overlay="true">{items(DropdownMenuItem)}</DropdownMenuContent>
					</DropdownMenu>
				</>
			) : slide}
		</li>
	);
}

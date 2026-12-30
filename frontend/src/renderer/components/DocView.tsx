import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { undo, undoDepth } from "prosemirror-history";
import { Slice, type Node } from "prosemirror-model";
import { EditorState, Selection, type Command, type Transaction } from "prosemirror-state";
import { addColumnAfter, addColumnBefore, addRowAfter, addRowBefore, deleteColumn, deleteRow, deleteTable, isInTable } from "prosemirror-tables";
import { EditorView } from "prosemirror-view";
import "github-markdown-css/github-markdown.css";
import "./markdown/markdown-file.css";
import "./doc-editor.css";
import { Bold, Italic, Link, List, ListChecks, ListOrdered, Table2, Undo2 } from "@/components/app-icons";
import { useMarkdownFontsReady } from "../hooks/useMarkdownFontsReady";
import { useArtifactPageEdits, type ArtifactPageEdits } from "../hooks/useArtifactPageEdits";
import { MAX_ARTIFACT_TEXT_BYTES } from "../lib/artifacts";
import {
	currentLink,
	currentList,
	currentStyle,
	docPlugins,
	hasMark,
	insertBlock,
	linkAddress,
	linkCommand,
	listCommand,
	markCommand,
	newTable,
	styleCommand,
	type DocList,
	type DocStyle,
} from "../lib/doc-commands";
import { canonicalBlocks, childrenOf, placeOf, rawKey, readDoc, type DocFile } from "../lib/doc-file";
import { mergeDoc } from "../lib/doc-merge";
import { docNodeViews, type DocPart } from "../lib/doc-node-views";
import { docSchema } from "../lib/doc-schema";
import { imageMarkdown, writeDoc } from "../lib/doc-write";
import { isSystemBrowserLink, isWebLink, openLinkInSystemBrowser } from "../lib/external-link-policy";
import { useUiStore } from "../stores/ui-store";
import { AppBrowserLinkContext } from "./AppLink";
import { useArtifactBar } from "./artifact-comments/artifact-bar";
import { EditorTool, EditorToolDivider } from "./editor/EditorTool";
import { MediaGalleryProvider } from "./MediaViewer";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

/** Typing is saved once it pauses, and at least this often while it does not. */
const SAVE_PAUSE_MS = 800;
const SAVE_AT_LEAST_MS = 5000;
/** What is typed stays clear of the bottom bar, which lies over the page. */
const CLEAR_OF_BAR = { top: 16, right: 0, bottom: 80, left: 0 };

/** Draws Markdown as the file's own view does, for the parts the editor cannot change. */
export type DrawMarkdown = (markdown: string) => ReactNode;

type DocViewProps = {
	/** The file as it shows without the editor: until it is read, and when it cannot be edited here. */
	children: ReactNode;
	draw: DrawMarkdown;
	/** Told when the document can be written in, and when it is gone. */
	onWriting: (writing: boolean) => void;
	path: string;
	rawUrl?: string;
	revision: string;
	sessionId: string;
	/** Set to a function that saves what was typed so far. */
	settle: RefObject<(() => Promise<void>) | null>;
};

/**
 * A local Markdown file, written in like a document: headings, lists and tables.
 * Each change goes into the file, and what the agent writes there meanwhile comes
 * into the open document around what the person is typing.
 */
export function DocView({ children, draw, onWriting, path, rawUrl, revision, sessionId, settle }: DocViewProps) {
	const edits = useArtifactPageEdits({ path, rawUrl, revision, sessionId });
	const { content, hold } = edits;
	useEffect(() => hold(), [hold]);
	const fontsReady = useMarkdownFontsReady();
	const readable = useMemo(() => content !== null && readDoc(content) !== null, [content]);
	// A version that cannot be edited here takes the place of an open one only when nothing typed there would go with it.
	const [unsaved, setUnsaved] = useState(false);
	if (content === null || !fontsReady || (!readable && !unsaved)) return children;
	return <DocEditor content={content} draw={draw} edits={edits} onUnsaved={setUnsaved} onWriting={onWriting} settle={settle} />;
}

type DocSession = {
	view: EditorView;
	state: EditorState;
	/** The file the open document was last the same as. */
	base: DocFile;
	/** The file as someone else last wrote it, and what it has had for each block, so an undone change brings back exactly that. */
	origin: DocFile;
	known: Map<string, string>;
	saving: boolean;
	closed: boolean;
	timer: number | undefined;
	unsavedSince: number;
};

const emptyDoc = () => docSchema.nodes.doc!.create(null, [docSchema.nodes.paragraph!.create()]);
const docOf = (file: DocFile) => (file.nodes.length ? docSchema.nodes.doc!.create(null, file.nodes) : emptyDoc());

const blocksOf = ({ state: { doc } }: DocSession): Node[] => childrenOf(doc);

function isUnsaved(session: DocSession): boolean {
	const blocks = canonicalBlocks(blocksOf(session));
	const { keys } = session.base;
	return blocks.length !== keys.length || blocks.some((node, i) => rawKey(node) !== keys[i]);
}

function remember(known: Map<string, string>, file: DocFile): void {
	file.nodes.forEach((node, i) => {
		const { end, start } = placeOf(node)!;
		if (!known.has(file.keys[i]!)) known.set(file.keys[i]!, file.source.slice(start, end));
	});
}

/** A file over this size could be written, but never edited again. */
const isTooBig = (source: string) => source.length > MAX_ARTIFACT_TEXT_BYTES || new TextEncoder().encode(source).length > MAX_ARTIFACT_TEXT_BYTES;

const Drawn = memo(({ draw, markdown }: { draw: DrawMarkdown; markdown: string }) => <>{draw(markdown)}</>);

/** The labels of the footnotes a document points at, in the order it does. */
function footnotesIn(doc: Node): string[] {
	const labels = new Set<string>();
	doc.descendants((node) => { if (node.attrs.kind === "footnoteReference") labels.add(footnoteLabel(node.attrs.markdown)); });
	return [...labels];
}

const footnoteLabel = (markdown: string) => markdown.slice(2, -1).toLowerCase();

function DocEditor({ content, draw, edits, onUnsaved, onWriting, settle }: {
	content: string;
	draw: DrawMarkdown;
	edits: ArtifactPageEdits;
	onUnsaved: (unsaved: boolean) => void;
	onWriting: (writing: boolean) => void;
	settle: RefObject<(() => Promise<void>) | null>;
}) {
	const { t } = useTranslation();
	const hostRef = useRef<HTMLDivElement>(null);
	const sessionRef = useRef<DocSession | null>(null);
	const [state, setState] = useState<EditorState | null>(null);
	const openInAppBrowser = useContext(AppBrowserLinkContext);
	const toast = useCallback((title: string, body?: string) => useUiStore.getState().showGlobalToast(title, body, "error"), []);
	// The editor outlives each render: what it calls is read when it is called.
	const { change, settled } = edits;
	const latest = useRef({ change, draw, onUnsaved, openInAppBrowser, t, toast });
	latest.current = { change, draw, onUnsaved, openInAppBrowser, t, toast };
	const [parts, setParts] = useState<ReadonlyMap<HTMLElement, DocPart>>(new Map());
	// Drawn anew only for someone else's version, which may have come with new pictures: each save here would make them blink.
	const [drawn, setDrawn] = useState({ draw, footnotes: [] as DocFile["footnotes"], addresses: "" });

	const engine = useMemo(() => {
		const dispatch = (session: DocSession, tr: Transaction) => {
			session.state = session.state.apply(tr);
			if (session.closed) return;
			session.view.updateState(session.state);
			setState(session.state);
			if (tr.docChanged) check(session);
		};
		const check = (session: DocSession) => {
			const unsaved = isUnsaved(session);
			if (!session.closed) latest.current.onUnsaved(unsaved);
			window.clearTimeout(session.timer);
			if (!unsaved) {
				session.unsavedSince = 0;
				return;
			}
			session.unsavedSince ||= performance.now();
			const wait = Math.min(SAVE_PAUSE_MS, session.unsavedSince + SAVE_AT_LEAST_MS - performance.now());
			session.timer = window.setTimeout(() => save(session), session.closed ? 0 : Math.max(0, wait));
		};
		/** Brings a newer version of the file into the open document. False when it is none, or does not fit what was typed. */
		const takeIn = (session: DocSession, source: string): boolean => {
			const theirs = readDoc(source);
			if (!theirs) return false;
			let both = false;
			const taken = () => {
				session.base = theirs;
				session.origin = theirs;
				remember(session.known, theirs);
				if (!session.closed) setDrawn({ draw: latest.current.draw, footnotes: theirs.footnotes, addresses: theirs.addresses });
			};
			if (!isUnsaved(session) && (!theirs.nodes.length || !session.base.nodes.length)) {
				const { doc } = session.state;
				taken();
				dispatch(session, session.state.tr.replaceWith(0, doc.content.size, docOf(theirs).content).setMeta("addToHistory", false));
			} else if (!theirs.nodes.length) taken();
			else {
				const merged = mergeDoc(() => session.state.tr, session.base.nodes, theirs.nodes);
				if (!merged) return false;
				both = merged.both;
				taken();
				dispatch(session, merged.tr.setMeta("addToHistory", false));
			}
			check(session);
			if (both) useUiStore.getState().showGlobalToast(latest.current.t("artifacts.docs.bothKept"), latest.current.t("artifacts.docs.bothKeptDetail"));
			return true;
		};
		const save = (session: DocSession) => {
			if (session.saving) return;
			if (!session.closed && session.view.composing) {
				window.clearTimeout(session.timer);
				session.timer = window.setTimeout(() => save(session), SAVE_PAUSE_MS);
				return;
			}
			if (!isUnsaved(session)) return;
			session.saving = true;
			session.unsavedSince = 0;
			let written: DocFile | null = null;
			let tooBig = false;
			latest.current.change({
				apply: (source) => {
					if (source !== session.base.source && !takeIn(session, source)) return null;
					written = writeDoc(session.base, blocksOf(session), session.origin, session.known);
					tooBig = written !== null && isTooBig(written.source);
					return tooBig ? null : written?.source ?? null;
				},
				rebase: true,
				shown: () => true,
				onSaved: () => {
					session.saving = false;
					if (written) session.base = written;
					check(session);
				},
				onRefused: () => {
					session.saving = false;
					latest.current.toast(latest.current.t("artifacts.editText.failed"), latest.current.t(tooBig ? "artifacts.docs.tooBigDetail" : "artifacts.docs.notSavedDetail"));
				},
				onFailed: () => { session.saving = false; },
			});
		};
		return { dispatch, save, takeIn };
	}, []);

	const first = useRef(content);
	useLayoutEffect(() => {
		const host = hostRef.current;
		const base = readDoc(first.current);
		latest.current.onUnsaved(false);
		if (!host || !base) return;
		const label = latest.current.t;
		const initial = EditorState.create({ doc: docOf(base), plugins: docPlugins() });
		const known = new Map<string, string>();
		remember(known, base);
		setDrawn({ draw: latest.current.draw, footnotes: base.footnotes, addresses: base.addresses });
		// A link opens while the document is read; while it is written in, a click there puts the caret in its words.
		let writing = false;
		const openLink = (event: MouseEvent): boolean => {
			const anchor = event.target instanceof Element ? event.target.closest("a") : null;
			if (!anchor) return false;
			event.preventDefault();
			if (writing && !event.metaKey && !event.ctrlKey) return false;
			const href = anchor.getAttribute("href") ?? "";
			const { openInAppBrowser: openHere } = latest.current;
			if (href.startsWith("#")) scrollToPart(host, href.slice(1));
			else if (openHere && isWebLink(href)) openHere(href);
			else if (isSystemBrowserLink(href)) void openLinkInSystemBrowser(href);
			return true;
		};
		const view = new EditorView({ mount: host }, {
			attributes: ({ doc }) => {
				const attributes: Record<string, string> = {
					"aria-label": label("artifacts.docs.label"),
					"aria-multiline": "true",
					class: "markdown-body ao-markdown doc-editor",
					"data-artifact-find-include": "true",
					role: "textbox",
				};
				if (doc.childCount === 1 && doc.child(0).type === docSchema.nodes.paragraph && !doc.child(0).content.size) attributes["data-empty-doc"] = "true";
				return attributes;
			},
			dispatchTransaction: (tr) => { if (sessionRef.current) engine.dispatch(sessionRef.current, tr); },
			clipboardTextParser: (text, _context, plain) => {
				const pasted = plain ? null : readDoc(text);
				// Addresses and footnotes have no place in the document, so what has them comes in as it is.
				return pasted?.nodes.length && !pasted.notes ? Slice.maxOpen(docOf(pasted).content) : null as unknown as Slice;
			},
			handleDOMEvents: {
				auxclick: (_view, event) => openLink(event),
				blur: () => {
					if (sessionRef.current) engine.save(sessionRef.current);
					return false;
				},
				click: (_view, event) => openLink(event),
				mousedown: (current) => {
					writing = current.hasFocus();
					return false;
				},
			},
			nodeViews: docNodeViews({
				set: (part, shown) => setParts((all) => new Map(all).set(part, shown)),
				remove: (part) => setParts((all) => {
					const left = new Map(all);
					left.delete(part);
					return left;
				}),
			}, (image) => imageMarkdown(image, true), { kept: label("artifacts.docs.kept"), task: label("artifacts.docs.task") }),
			scrollMargin: CLEAR_OF_BAR,
			scrollThreshold: CLEAR_OF_BAR,
			state: initial,
		});
		const session: DocSession = { base, origin: base, known, closed: false, saving: false, state: initial, timer: undefined, unsavedSince: 0, view };
		sessionRef.current = session;
		setState(initial);
		// A click below the last block goes on writing there.
		const scroller = host.closest<HTMLElement>("[data-artifact-scroll]");
		const writeBelow = (event: MouseEvent) => {
			const target = event.target as HTMLElement;
			if (!scroller || target.closest("[data-artifact-comment-ui], .doc-footnotes") || host.contains(target) || event.clientY < host.getBoundingClientRect().bottom || event.clientX > scroller.getBoundingClientRect().left + scroller.clientWidth) return;
			event.preventDefault();
			writeOn(session);
		};
		scroller?.addEventListener("mousedown", writeBelow);
		return () => {
			scroller?.removeEventListener("mousedown", writeBelow);
			window.clearTimeout(session.timer);
			sessionRef.current = null;
			session.closed = true;
			// Saved from the state it leaves, or by the save under way once that is done.
			engine.save(session);
			view.destroy();
		};
	}, [engine]);

	useEffect(() => {
		onWriting(true);
		return () => onWriting(false);
	}, [onWriting]);

	useEffect(() => {
		const saveNow = async () => {
			const session = sessionRef.current;
			await settled();
			if (session && isUnsaved(session)) engine.save(session);
			await settled();
		};
		settle.current = saveNow;
		return () => { if (settle.current === saveNow) settle.current = null; };
	}, [engine, settle, settled]);

	useEffect(() => {
		const session = sessionRef.current;
		if (!session || content === session.base.source) return;
		let current = true;
		const take = () => {
			if (!current || session.closed || content === session.base.source) return;
			if (session.view.composing) {
				session.view.dom.addEventListener("compositionend", () => window.setTimeout(take), { once: true });
				return;
			}
			if (!engine.takeIn(session, content)) latest.current.toast(latest.current.t("artifacts.editText.failed"), latest.current.t("artifacts.docs.notSavedDetail"));
		};
		take();
		return () => { current = false; };
	}, [content, engine]);

	const run = useCallback((command: Command) => {
		const session = sessionRef.current;
		if (!session) return;
		command(session.state, session.view.dispatch, session.view);
		session.view.focus();
	}, []);

	const doc = state?.doc;
	const labels = useMemo(() => (doc ? footnotesIn(doc) : []), [doc]);
	const notes = useMemo(() => {
		const shown = labels.flatMap((label) => drawn.footnotes.filter((note) => note.label.toLowerCase() === label));
		return shown.length ? `${shown.map(({ label }) => `[^${label}]`).join(" ")}\n\n${shown.map(({ markdown }) => markdown).join("\n\n")}${drawn.addresses}` : "";
	}, [drawn, labels]);
	const drawPart = ({ kind, markdown }: DocPart): ReactNode => {
		if (kind === "html") return markdown;
		if (kind === "footnoteReference") {
			const label = footnoteLabel(markdown);
			const target = `user-content-fn-${encodeURIComponent(label)}`;
			return (
				<sup>
					<a
						data-footnote={label}
						data-footnote-ref=""
						href={`#${target}`}
						onClick={(event) => {
							event.preventDefault();
							if (hostRef.current) scrollToPart(hostRef.current, target);
						}}
					>
						{labels.indexOf(label) + 1}
					</a>
				</sup>
			);
		}
		return <Drawn draw={drawn.draw} markdown={markdown.includes("[") && kind === "block" ? markdown + drawn.addresses : markdown} />;
	};

	return (
		<MediaGalleryProvider>
			<div className="pb-24">
				<div data-placeholder={t("artifacts.docs.placeholder")} ref={hostRef} />
				{notes ? (
					<div
						className="markdown-body ao-markdown doc-footnotes"
						onClickCapture={(event) => {
							const back = event.target instanceof Element ? event.target.closest("[data-footnote-backref]") : null;
							const label = back?.closest("li")?.id.replace("user-content-fn-", "");
							if (!label || !hostRef.current) return;
							event.preventDefault();
							event.stopPropagation();
							hostRef.current.querySelector(`[data-footnote="${CSS.escape(decodeURIComponent(label))}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
						}}
					>
						<Drawn draw={drawn.draw} markdown={notes} />
					</div>
				) : null}
				{Array.from(parts, ([host, part]) => createPortal(drawPart(part), host, host.dataset.part))}
				{state ? <DocTools onRun={run} state={state} /> : null}
			</div>
		</MediaGalleryProvider>
	);
}

function writeOn({ view }: DocSession): void {
	const { doc, tr } = view.state;
	const last = doc.lastChild;
	if (last?.type !== docSchema.nodes.paragraph) tr.insert(doc.content.size, docSchema.nodes.paragraph!.create());
	view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)).scrollIntoView());
	view.focus();
}

/** Goes to a footnote, or to the heading a link names the way GitHub does. */
function scrollToPart(host: HTMLElement, fragment: string): void {
	const seen = new Map<string, number>();
	const heading = Array.from(host.querySelectorAll("h1, h2, h3, h4, h5, h6")).find((each) => {
		const slug = (each.textContent ?? "").trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replaceAll(" ", "-");
		const count = seen.get(slug) ?? 0;
		seen.set(slug, count + 1);
		return (count ? `${slug}-${count}` : slug) === decodeURIComponent(fragment);
	});
	(heading ?? host.parentElement?.querySelector(`[id="${CSS.escape(fragment)}"]`))?.scrollIntoView({ behavior: "smooth", block: "start" });
}

const STYLES: readonly DocStyle[] = ["text", "heading1", "heading2", "heading3", "quote", "code"];
const LISTS = [
	{ value: "bullet_list", icon: List, label: "artifacts.docs.bulletList" },
	{ value: "ordered_list", icon: ListOrdered, label: "artifacts.docs.numberedList" },
	{ value: "check_list", icon: ListChecks, label: "artifacts.docs.checkList" },
] as const;

/** The document's tools, at the start of the viewer's bottom bar. */
function DocTools({ onRun, state }: { onRun: (command: Command) => void; state: EditorState }) {
	const { t } = useTranslation();
	const bar = useArtifactBar();
	if (!bar?.start) return null;
	const icon = "size-icon-sm";
	const style = currentStyle(state);
	const styleName = (each: DocStyle) => {
		if (each === "text") return t("artifacts.docs.text");
		if (each === "quote") return t("artifacts.docs.quote");
		if (each === "code") return t("artifacts.docs.code");
		return t("artifacts.docs.heading", { level: each.slice(-1) });
	};
	const list = currentList(state);
	const ListIcon = LISTS.find(({ value }) => value === list)?.icon ?? List;
	const inTable = isInTable(state);
	const backToText = (event: Event) => {
		event.preventDefault();
		onRun(() => true);
	};
	const tableChanges: readonly (readonly [string, Command])[] = [
		[t("artifacts.docs.rowAbove"), addRowBefore],
		[t("artifacts.docs.rowBelow"), addRowAfter],
		[t("artifacts.docs.columnBefore"), addColumnBefore],
		[t("artifacts.docs.columnAfter"), addColumnAfter],
	];
	const tableRemovals: readonly (readonly [string, Command])[] = [
		[t("artifacts.docs.deleteRow"), deleteRow],
		[t("artifacts.docs.deleteColumn"), deleteColumn],
		[t("artifacts.docs.deleteTable"), deleteTable],
	];
	return createPortal(
		<div
			aria-label={t("artifacts.docs.tools")}
			className="contents"
			// The words stay selected while a tool is used on them.
			onMouseDown={(event) => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); }}
			role="toolbar"
		>
			<EditorTool disabled={!undoDepth(state)} label={t("shortcut.undo")} onClick={() => onRun(undo)}><Undo2 aria-hidden="true" className={icon} /></EditorTool>
			<EditorToolDivider />
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<EditorTool label={t("artifacts.docs.style")} menu text={styleName(style ?? "text")} />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" onCloseAutoFocus={backToText} side="top">
					<DropdownMenuRadioGroup onValueChange={(value) => onRun(styleCommand(value as DocStyle))} value={style ?? ""}>
						{STYLES.map((each) => <DropdownMenuRadioItem key={each} value={each}>{styleName(each)}</DropdownMenuRadioItem>)}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			<EditorTool label={t("artifacts.slides.tools.bold")} onClick={() => onRun(markCommand("strong"))} pressed={hasMark(state, docSchema.marks.strong!)}><Bold aria-hidden="true" className={icon} /></EditorTool>
			<EditorTool label={t("artifacts.slides.tools.italic")} onClick={() => onRun(markCommand("em"))} pressed={hasMark(state, docSchema.marks.em!)}><Italic aria-hidden="true" className={icon} /></EditorTool>
			<LinkTool onRun={onRun} state={state} />
			<EditorToolDivider />
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<EditorTool label={t("artifacts.docs.lists")} menu><ListIcon aria-hidden="true" className={icon} /></EditorTool>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" onCloseAutoFocus={backToText} side="top">
					<DropdownMenuRadioGroup value={list ?? ""}>
						{LISTS.map(({ icon: Icon, label, value }) => (
							// Picking the list it is in takes the list off.
							<DropdownMenuRadioItem key={value} onSelect={() => onRun(listCommand(value satisfies DocList))} value={value}>
								<Icon aria-hidden="true" className={icon} />
								{t(label)}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			{inTable ? (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<EditorTool label={t("artifacts.slides.tools.table")} menu><Table2 aria-hidden="true" className={icon} /></EditorTool>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="start" onCloseAutoFocus={backToText} side="top">
						{tableChanges.map(([label, command]) => <DropdownMenuItem key={label} onSelect={() => onRun(command)}>{label}</DropdownMenuItem>)}
						<DropdownMenuSeparator />
						{tableRemovals.map(([label, command]) => <DropdownMenuItem key={label} onSelect={() => onRun(command)}>{label}</DropdownMenuItem>)}
					</DropdownMenuContent>
				</DropdownMenu>
			) : (
				<EditorTool label={t("artifacts.slides.tools.table")} onClick={() => onRun(insertBlock(newTable()))}><Table2 aria-hidden="true" className={icon} /></EditorTool>
			)}
		</div>,
		bar.start,
	);
}

/** The link on the selected words: where it goes, to set or take off. */
function LinkTool({ onRun, state }: { onRun: (command: Command) => void; state: EditorState }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const [typed, setTyped] = useState("");
	const link = currentLink(state);
	const address = linkAddress(typed);
	const finish = (command: Command) => {
		setOpen(false);
		onRun(command);
	};
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (address) finish(linkCommand(address));
	};
	return (
		<Popover
			onOpenChange={(next) => {
				if (next) setTyped(link?.href ?? "");
				setOpen(next);
			}}
			open={open}
		>
			<PopoverTrigger asChild>
				<EditorTool label={t("artifacts.docs.link")} pressed={Boolean(link)}><Link aria-hidden="true" className="size-icon-sm" /></EditorTool>
			</PopoverTrigger>
			<PopoverContent
				align="start"
				aria-label={t("artifacts.docs.link")}
				className="w-80 p-2"
				data-browser-native-overlay="true"
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					onRun(() => true);
				}}
				side="top"
			>
				<form className="flex items-center gap-2" onSubmit={submit}>
					<Input aria-label={t("artifacts.docs.linkAddress")} onChange={(event) => setTyped(event.target.value)} placeholder={t("artifacts.docs.linkAddress")} value={typed} />
					{link ? <Button onClick={() => finish(linkCommand(null))} size="sm" type="button" variant="secondary">{t("artifacts.docs.linkRemove")}</Button> : null}
					<Button disabled={!address} size="sm" type="submit">{t("artifacts.docs.linkApply")}</Button>
				</form>
			</PopoverContent>
		</Popover>
	);
}

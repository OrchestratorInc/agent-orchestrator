import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { undo, undoDepth } from "prosemirror-history";
import type { Node } from "prosemirror-model";
import { EditorState, Selection, type Command, type Transaction } from "prosemirror-state";
import { addColumnAfter, addColumnBefore, addRowAfter, addRowBefore, deleteColumn, deleteRow, deleteTable, isInTable } from "prosemirror-tables";
import { EditorView } from "prosemirror-view";
import "github-markdown-css/github-markdown.css";
import "./markdown/markdown-file.css";
import "./doc-editor.css";
import { Bold, Image, Italic, Link, List, ListChecks, ListOrdered, Table2, Undo2 } from "@/components/app-icons";
import { useArtifactPageEdits, type ArtifactPageEdits } from "../hooks/useArtifactPageEdits";
import { MAX_ARTIFACT_SOURCE_BYTES } from "../lib/artifacts";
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
	newPicture,
	newTable,
	styleCommand,
	type DocList,
	type DocStyle,
} from "../lib/doc-commands";
import { readDoc, writeDoc, type DocFile } from "../lib/doc-file";
import { mergeDoc } from "../lib/doc-merge";
import { docNodeViews } from "../lib/doc-node-views";
import { docSchema } from "../lib/doc-schema";
import { isSystemBrowserLink, isWebLink, openLinkInSystemBrowser } from "../lib/external-link-policy";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { AppBrowserLinkContext } from "./AppLink";
import { useArtifactBar } from "./artifact-comments/artifact-bar";
import { EditorTool, EditorToolDivider } from "./editor/EditorTool";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

/** Typing is saved once it pauses, and at least this often while it does not. */
const SAVE_PAUSE_MS = 800;
const SAVE_AT_LEAST_MS = 5000;
/** What is typed stays clear of the bottom bar, which lies over the page. */
const CLEAR_OF_BAR = { top: 16, right: 0, bottom: 80, left: 0 };

type DocViewProps = {
	/** The page itself, for a file that cannot be shown as a document. */
	children: ReactNode;
	page: string;
	path: string;
	rawUrl?: string;
	readOnly: boolean;
	revision: string;
	sessionId: string;
};

/**
 * A local document, written in like one: headings, lists, tables and pictures.
 * Each change goes into its one HTML file, and what the agent writes there
 * meanwhile comes into the open document around what the person is typing.
 */
export function DocView({ children, page, path, rawUrl, readOnly, revision, sessionId }: DocViewProps) {
	const edits = useArtifactPageEdits({ path, rawUrl, revision, sessionId });
	const { change, content, hold, unreadable } = edits;
	useEffect(() => hold(), [hold]);
	const readable = useMemo(() => content !== null && readDoc(content) !== null, [content]);
	// A version that is no document takes the place of an open one only when nothing typed there would go with it.
	const [unsaved, setUnsaved] = useState(false);
	if (content === null) return unreadable ? children : null;
	if (!readable && !unsaved) return children;
	return <DocEditor change={change} content={content} key={readOnly ? "read" : "write"} onUnsaved={setUnsaved} page={page} readOnly={readOnly} />;
}

type DocSession = {
	view: EditorView;
	state: EditorState;
	/** The file the open document was last the same as, and its nodes then. */
	base: DocFile;
	saving: boolean;
	closed: boolean;
	timer: number | undefined;
	unsavedSince: number;
};

const emptyDoc = () => docSchema.nodes.doc!.create(null, [docSchema.nodes.paragraph!.create()]);
const docOf = (file: DocFile) => (file.nodes.length ? docSchema.nodes.doc!.create(null, file.nodes) : emptyDoc());

/** The document's blocks. The empty line shown for a file with none is not one. */
function blocksOf({ base, state: { doc } }: DocSession): Node[] {
	if (!base.nodes.length && doc.childCount === 1 && !doc.child(0).content.size && doc.child(0).type === docSchema.nodes.paragraph) return [];
	return Array.from({ length: doc.childCount }, (_, i) => doc.child(i));
}

function isUnsaved(session: DocSession): boolean {
	const blocks = blocksOf(session);
	const { nodes } = session.base;
	return blocks.length !== nodes.length || blocks.some((node, i) => node !== nodes[i] && !node.eq(nodes[i]!));
}

/** A file over this size could be written, but never read again to edit it. */
const isTooBig = (source: string) => source.length > MAX_ARTIFACT_SOURCE_BYTES || new TextEncoder().encode(source).length > MAX_ARTIFACT_SOURCE_BYTES;

function DocEditor({ change, content, onUnsaved, page, readOnly }: {
	change: ArtifactPageEdits["change"];
	content: string;
	onUnsaved: (unsaved: boolean) => void;
	page: string;
	readOnly: boolean;
}) {
	const { t } = useTranslation();
	const hostRef = useRef<HTMLDivElement>(null);
	const sessionRef = useRef<DocSession | null>(null);
	const [state, setState] = useState<EditorState | null>(null);
	const openInAppBrowser = useContext(AppBrowserLinkContext);
	const toast = useCallback((title: string, body?: string) => useUiStore.getState().showGlobalToast(title, body, "error"), []);
	// The editor outlives each render: what it calls is read when it is called.
	const latest = useRef({ change, onUnsaved, openInAppBrowser, t, toast });
	latest.current = { change, onUnsaved, openInAppBrowser, t, toast };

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
			if (!isUnsaved(session) && (!theirs.nodes.length || !session.base.nodes.length)) {
				const { doc } = session.state;
				session.base = theirs;
				dispatch(session, session.state.tr.replaceWith(0, doc.content.size, docOf(theirs).content).setMeta("addToHistory", false));
			} else if (!theirs.nodes.length) session.base = theirs;
			else {
				const merged = mergeDoc(() => session.state.tr, session.base.nodes, theirs.nodes);
				if (!merged) return false;
				both = merged.both;
				session.base = theirs;
				dispatch(session, merged.tr.setMeta("addToHistory", false));
			}
			check(session);
			if (both) useUiStore.getState().showGlobalToast(latest.current.t("artifacts.docs.bothKept"), latest.current.t("artifacts.docs.bothKeptDetail"));
			return true;
		};
		const save = (session: DocSession) => {
			if (session.saving || readOnly) return;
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
					written = writeDoc(session.base, blocksOf(session));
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
	}, [readOnly]);

	const addPictures = useCallback((files: readonly File[]) => {
		for (const file of files) {
			const reader = new FileReader();
			reader.onload = () => {
				const session = sessionRef.current;
				if (!session || typeof reader.result !== "string") return;
				// Pictures added before this one may not be saved yet.
				const open = writeDoc(session.base, blocksOf(session)) ?? session.base;
				if (isTooBig(open.source + reader.result)) {
					latest.current.toast(latest.current.t("artifacts.docs.imageTooBig"));
					return;
				}
				insertBlock(newPicture(reader.result))(session.state, session.view.dispatch);
			};
			reader.readAsDataURL(file);
		}
	}, []);

	const first = useRef(content);
	useLayoutEffect(() => {
		const host = hostRef.current;
		const base = readDoc(first.current);
		latest.current.onUnsaved(false);
		if (!host || !base) return;
		const label = latest.current.t;
		const initial = EditorState.create({ doc: docOf(base), plugins: docPlugins(!readOnly) });
		const pictures = (data: DataTransfer | null) => Array.from(data?.files ?? []).filter((file) => file.type.startsWith("image/"));
		const openLink = (event: MouseEvent): boolean => {
			const anchor = event.target instanceof Element ? event.target.closest("a") : null;
			if (!anchor) return false;
			event.preventDefault();
			const href = anchor.getAttribute("href") ?? "";
			if (!readOnly && !event.metaKey && !event.ctrlKey) return false;
			const { openInAppBrowser: openHere } = latest.current;
			if (openHere && isWebLink(href)) openHere(href);
			else if (isSystemBrowserLink(href)) void openLinkInSystemBrowser(href);
			return true;
		};
		const view = new EditorView({ mount: host }, {
			attributes: ({ doc }) => {
				const attributes: Record<string, string> = {
					"aria-label": label("artifacts.docs.label"),
					"aria-multiline": "true",
					class: "markdown-body ao-markdown doc-editor",
					role: "textbox",
				};
				if (readOnly) attributes["aria-readonly"] = "true";
				else if (doc.childCount === 1 && doc.child(0).type === docSchema.nodes.paragraph && !doc.child(0).content.size) attributes["data-empty-doc"] = "true";
				return attributes;
			},
			dispatchTransaction: (tr) => { if (sessionRef.current) engine.dispatch(sessionRef.current, tr); },
			editable: () => !readOnly,
			handleDOMEvents: {
				auxclick: (_view, event) => openLink(event),
				blur: () => {
					if (sessionRef.current) engine.save(sessionRef.current);
					return false;
				},
				click: (_view, event) => openLink(event),
			},
			handleDrop: (_view, event, _slice, moved) => {
				const files = moved ? [] : pictures(event.dataTransfer);
				if (!files.length) return false;
				event.preventDefault();
				addPictures(files);
				return true;
			},
			handlePaste: (_view, event) => {
				const files = pictures(event.clipboardData);
				if (!files.length || event.clipboardData?.getData("text/html")) return false;
				addPictures(files);
				return true;
			},
			nodeViews: docNodeViews(page, { caption: label("artifacts.docs.caption"), kept: label("artifacts.docs.kept"), task: label("artifacts.docs.task") }),
			scrollMargin: CLEAR_OF_BAR,
			scrollThreshold: CLEAR_OF_BAR,
			state: initial,
		});
		const session: DocSession = { base, closed: false, saving: false, state: initial, timer: undefined, unsavedSince: 0, view };
		sessionRef.current = session;
		setState(initial);
		return () => {
			window.clearTimeout(session.timer);
			sessionRef.current = null;
			session.closed = true;
			// Saved from the state it leaves, or by the save under way once that is done.
			engine.save(session);
			view.destroy();
		};
	}, [addPictures, engine, page, readOnly]);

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

	/** A click below the last block goes on writing there. */
	const writeOn = () => run((current, dispatch) => {
		const { doc, tr } = current;
		const last = doc.lastChild;
		if (last?.type === docSchema.nodes.paragraph) tr.setSelection(Selection.atEnd(doc));
		else {
			tr.insert(doc.content.size, docSchema.nodes.paragraph!.create());
			tr.setSelection(Selection.atEnd(tr.doc));
		}
		dispatch?.(tr.scrollIntoView());
		return true;
	});

	return (
		<div
			className={cn("ao-document-surface board-scrollbar absolute inset-0 overflow-x-hidden overflow-y-auto overscroll-contain select-text", !readOnly && "pb-24")}
			data-artifact-find-content=""
			data-artifact-scroll=""
			onMouseDown={(event) => {
				if (readOnly || event.target !== event.currentTarget || !hostRef.current || event.clientY < hostRef.current.getBoundingClientRect().bottom) return;
				event.preventDefault();
				writeOn();
			}}
		>
			<div data-placeholder={t("artifacts.docs.placeholder")} ref={hostRef} />
			{state && !readOnly ? <DocTools onPictures={addPictures} onRun={run} state={state} /> : null}
		</div>
	);
}

const STYLES: readonly DocStyle[] = ["text", "heading1", "heading2", "heading3", "quote", "code"];
const LISTS = [
	{ value: "bullet_list", icon: List, label: "artifacts.docs.bulletList" },
	{ value: "ordered_list", icon: ListOrdered, label: "artifacts.docs.numberedList" },
	{ value: "check_list", icon: ListChecks, label: "artifacts.docs.checkList" },
] as const;

/** The document's tools, at the start of the viewer's bottom bar. */
function DocTools({ onPictures, onRun, state }: { onPictures: (files: readonly File[]) => void; onRun: (command: Command) => void; state: EditorState }) {
	const { t } = useTranslation();
	const bar = useArtifactBar();
	const fileRef = useRef<HTMLInputElement>(null);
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
			<EditorTool label={t("artifacts.docs.image")} onClick={() => fileRef.current?.click()}><Image aria-hidden="true" className={icon} /></EditorTool>
			<input
				accept="image/*"
				aria-hidden="true"
				className="hidden"
				onChange={(event) => {
					const files = Array.from(event.target.files ?? []);
					event.target.value = "";
					onPictures(files);
				}}
				ref={fileRef}
				tabIndex={-1}
				type="file"
			/>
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

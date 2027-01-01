import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { createEditor, definePlugin, union, type Editor } from "@prosekit/core";
import { defineGapCursor } from "@prosekit/extensions/gap-cursor";
import { definePlaceholder } from "@prosekit/extensions/placeholder";
import { defineVirtualSelection } from "@prosekit/extensions/virtual-selection";
import type { Node, Slice } from "prosemirror-model";
import { EditorState, NodeSelection, Selection, type Command } from "prosemirror-state";
import { isInTable } from "prosemirror-tables";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import "github-markdown-css/github-markdown.css";
import "./markdown/markdown-file.css";
import "./doc-editor.css";
import { Pencil } from "@/components/app-icons";
import { useMarkdownFontsReady } from "../hooks/useMarkdownFontsReady";
import { useArtifactPageEdits, type ArtifactPageEdits } from "../hooks/useArtifactPageEdits";
import { docPlugins, placeOfPart } from "../lib/doc-commands";
import { readDoc, type DocFile } from "../lib/doc-file";
import { docNodeViews, type DocPart } from "../lib/doc-node-views";
import { pastedMarkdown, pastedText } from "../lib/doc-paste";
import { docSchema, docSpecs } from "../lib/doc-schema";
import { docEngine, docOf, isMarked, openDocSession, type DocSession } from "../lib/doc-session";
import { askedSource } from "../lib/doc-typing";
import { imageMarkdown } from "../lib/doc-write";
import { isSystemBrowserLink, isWebLink, openLinkInSystemBrowser } from "../lib/external-link-policy";
import { useUiStore } from "../stores/ui-store";
import { AppBrowserLinkContext } from "./AppLink";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { CalloutTitle, CodeTools, DocMenus, SourceEditor, type SourceEdit } from "./DocMenus";
import { MathFormula } from "./chat/MathFormula";
import { DocTools } from "./DocTools";
import { MediaGalleryProvider } from "./MediaViewer";
import { Button } from "./ui/button";

/** What is typed stays clear of the bottom bar, which lies over the page. */
const CLEAR_OF_BAR = { top: 16, right: 0, bottom: 80, left: 0 };

/** Draws Markdown as the file's own view does, for the parts the editor cannot change. */
export type DrawMarkdown = (markdown: string) => ReactNode;

type DocViewProps = {
	/** The file as it shows without the editor: until it is read, and when it cannot be edited here. */
	children: ReactNode;
	draw: DrawMarkdown;
	/** Told when the document holds text that is not in the file, and when it no longer does. */
	onUnsaved: (unsaved: boolean) => void;
	/** Told when the document can be written in, and when it is gone. */
	onWriting: (writing: boolean) => void;
	path: string;
	rawUrl?: string;
	revision: string;
	sessionId: string;
	/** Set to a function that saves what was typed so far. False when some of it is not in the file. */
	settle: RefObject<(() => Promise<boolean>) | null>;
};

/**
 * A local Markdown file, written in like a document: headings, lists and tables.
 * Each change goes into the file, and what the agent writes there meanwhile comes
 * into the open document around what the person is typing.
 */
export function DocView({ children, draw, onUnsaved, onWriting, path, rawUrl, revision, sessionId, settle }: DocViewProps) {
	const edits = useArtifactPageEdits({ path, rawUrl, revision, sessionId });
	const { content, hold } = edits;
	useEffect(() => hold(), [hold]);
	const fontsReady = useMarkdownFontsReady();
	const readable = useMemo(() => content !== null && readDoc(content) !== null, [content]);
	// A version that cannot be edited here takes the place of an open one only when nothing typed there would go with it.
	const [unsaved, setUnsaved] = useState(false);
	useEffect(() => {
		onUnsaved(unsaved);
		return () => onUnsaved(false);
	}, [onUnsaved, unsaved]);
	if (content === null || !fontsReady || (!readable && !unsaved)) return children;
	return <DocEditor content={content} draw={draw} edits={edits} onUnsaved={setUnsaved} onWriting={onWriting} settle={settle} />;
}

/** A formula in a block of its own is drawn also when `$` in a line is only a dollar sign. */
const Drawn = memo(({ draw, markdown }: { draw: DrawMarkdown; markdown: string }) => {
	const formula = /^\$\$\r?\n([\s\S]*?)\r?\n\$\$\s*$/.exec(markdown)?.[1];
	return formula === undefined ? <>{draw(markdown)}</> : <MathFormula display tex={formula} />;
});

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
	settle: RefObject<(() => Promise<boolean>) | null>;
}) {
	const { t } = useTranslation();
	const hostRef = useRef<HTMLDivElement>(null);
	const sessionRef = useRef<(DocSession & { view: EditorView }) | null>(null);
	const [editor, setEditor] = useState<Editor | null>(null);
	const [state, setState] = useState<EditorState | null>(null);
	const [sourceEdit, setSourceEdit] = useState<SourceEdit | null>(null);
	const asking = useArtifactCommentsStore((comments) => comments.pickingFor !== null);
	const openInAppBrowser = useContext(AppBrowserLinkContext);
	const toast = useCallback((title: string, body?: string) => useUiStore.getState().showGlobalToast(title, body, "error"), []);
	// The editor outlives each render: what it calls is read when it is called.
	const { change, discardUnsaved, keepUnsaved, registerHandover, settled, tellLost } = edits;
	const latest = useRef({ change, discardUnsaved, keepUnsaved, draw, onUnsaved, openInAppBrowser, t, tellLost, toast });
	latest.current = { change, discardUnsaved, keepUnsaved, draw, onUnsaved, openInAppBrowser, t, tellLost, toast };
	const [parts, setParts] = useState<ReadonlyMap<HTMLElement, DocPart>>(new Map());
	// Drawn anew only for someone else's version, which may have come with new pictures: each save here would make them blink.
	const [drawn, setDrawn] = useState({ draw, footnotes: [] as DocFile["footnotes"], addresses: "" });

	const engine = useMemo(() => docEngine({
		change: (change) => latest.current.change(change),
		onAtRisk: () => latest.current.keepUnsaved(),
		onLost: (text) => {
			const { discardUnsaved: discard, t: say, tellLost: tell } = latest.current;
			if (text) tell(say("artifacts.editText.failed"), say("artifacts.docs.lostDetail"), text);
			else discard();
		},
		onState: setState,
		onBothKept: () => useUiStore.getState().showGlobalToast(latest.current.t("artifacts.docs.bothKept"), latest.current.t("artifacts.docs.bothKeptDetail")),
		onTaken: (theirs) => setDrawn({ draw: latest.current.draw, footnotes: theirs.footnotes, addresses: theirs.addresses }),
		onTrouble: (trouble) => {
			const { t: say, toast: tell } = latest.current;
			if (trouble === "formatting") tell(say("artifacts.docs.formattingNotSaved"), say("artifacts.docs.formattingNotSavedDetail"));
			else if (trouble === "part") tell(say("artifacts.docs.partNotSaved"), say("artifacts.docs.partNotSavedDetail"));
			else tell(say("artifacts.editText.failed"), say(trouble === "tooBig" ? "artifacts.docs.tooBigDetail" : "artifacts.docs.notSavedDetail"));
		},
		onUnsaved: (unsaved) => {
			// Typed back to what the file has: a save that failed before has nothing left to save.
			if (!unsaved) latest.current.discardUnsaved();
			latest.current.onUnsaved(unsaved);
		},
	}), []);

	const handOver = useCallback(() => {
		if (sessionRef.current) engine.handOver(sessionRef.current);
	}, [engine]);
	useEffect(() => registerHandover(handOver), [handOver, registerHandover]);

	const first = useRef(content);
	useLayoutEffect(() => {
		const host = hostRef.current;
		const base = readDoc(first.current);
		latest.current.onUnsaved(false);
		if (!host || !base) return;
		const label = latest.current.t;
		const made = createEditor({
			extension: union(docSpecs, defineGapCursor(), defineVirtualSelection(), definePlaceholder({
				placeholder: ({ doc, selection: { $anchor: { parent } } }) => {
					if (parent.type === docSchema.nodes.heading) return label("artifacts.docs.heading", { level: parent.attrs.level });
					return label(doc.childCount === 1 ? "artifacts.docs.placeholder" : "artifacts.docs.linePlaceholder");
				},
				strategy: (now) => !isInTable(now) && !now.selection.$anchor.parent.type.spec.code,
				// The library's plugins stand in reverse.
			}), definePlugin(docPlugins(() => useUiStore.getState().renderMath).reverse())),
		});
		const initial = EditorState.create({ doc: docOf(base), plugins: made.state.plugins });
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
		const editPart = (node: Node, at: number): boolean => {
			const { kept, kept_inline: inline, image } = docSchema.nodes;
			if (node.type !== kept && node.type !== image && !(node.type === inline && node.attrs.kind === "inlineMath")) return false;
			const anchor = anchorAt(made.view, at);
			// The library puts the focus back in the text a frame after a click, which would close the box.
			requestAnimationFrame(() => setSourceEdit({ kind: "part", node, anchor }));
			return true;
		};
		made.mount(host);
		const { view } = made;
		view.setProps({
			attributes: ({ doc }) => {
				const attributes: Record<string, string> = {
					"aria-label": label("artifacts.docs.label"),
					"aria-multiline": "true",
					class: "markdown-body ao-markdown ao-document doc-editor",
					"data-artifact-find-include": "true",
					role: "textbox",
				};
				if (doc.childCount === 1 && !doc.child(0).content.size) attributes["data-empty-doc"] = "true";
				return attributes;
			},
			decorations: ({ doc }) => {
				const session = sessionRef.current;
				const marked: Decoration[] = [];
				if (session) doc.forEach((block, at) => { if (isMarked(session, block)) marked.push(Decoration.node(at, at + block.nodeSize, { class: "doc-editor__unsaved", title: label("artifacts.docs.unsavedPart") })); });
				return DecorationSet.create(doc, marked);
			},
			dispatchTransaction: (tr) => {
				if (sessionRef.current) engine.dispatch(sessionRef.current, tr);
				const asked = askedSource(tr);
				if (asked) setSourceEdit({ kind: asked, node: null, anchor: anchorAt(view, view.state.selection.from) });
			},
			// With none, the library reads the text as plain lines.
			clipboardTextParser: (text, around, plain) => pastedText(text, around, plain) as Slice,
			handleKeyDown: ({ state: { selection } }, event) => event.key === "Enter" && selection instanceof NodeSelection && editPart(selection.node, selection.from),
			handlePaste: pastedMarkdown,
			handleDOMEvents: {
				auxclick: (_view, event) => openLink(event),
				blur: () => {
					if (sessionRef.current) engine.save(sessionRef.current, true);
					return false;
				},
				click: (_view, event) => openLink(event),
				// Not the library's double click, which comes while the button is down: its release would close the box.
				dblclick: (current, event) => {
					const part = event.target instanceof Element ? event.target.closest("[data-part]") : null;
					const at = part ? current.posAtDOM(part, 0, -1) : 0;
					const node = part && current.state.doc.nodeAt(at);
					return node !== null && editPart(node, at);
				},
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
			}, (image) => imageMarkdown(image, true), label("artifacts.docs.task")),
			scrollMargin: CLEAR_OF_BAR,
			scrollThreshold: CLEAR_OF_BAR,
			state: initial,
		});
		const session = openDocSession(base, initial, view);
		sessionRef.current = session;
		setState(view.state);
		setEditor(made);
		// A click below the last block goes on writing there.
		const scroller = host.closest<HTMLElement>("[data-artifact-scroll]");
		const writeBelow = (event: MouseEvent) => {
			const target = event.target as HTMLElement;
			if (!scroller || target.closest("[data-artifact-comment-ui], .doc-footnotes") || host.contains(target) || event.clientY < host.getBoundingClientRect().bottom || event.clientX > scroller.getBoundingClientRect().left + scroller.clientWidth) return;
			event.preventDefault();
			writeOn(view);
		};
		scroller?.addEventListener("mousedown", writeBelow);
		return () => {
			scroller?.removeEventListener("mousedown", writeBelow);
			sessionRef.current = null;
			setEditor(null);
			setSourceEdit(null);
			engine.close(session);
			made.unmount();
		};
	}, [engine]);

	useEffect(() => {
		onWriting(true);
		return () => onWriting(false);
	}, [onWriting]);

	useEffect(() => {
		const saveNow = async () => {
			const session = sessionRef.current;
			const saved = !session || await engine.settle(session, settled);
			if (!saved) latest.current.toast(latest.current.t("artifacts.editText.failed"), latest.current.t("artifacts.docs.stillOpenDetail"));
			return saved;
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
		command(session.view.state, session.view.dispatch, session.view);
		session.view.focus();
	}, []);

	const doc = state?.doc;
	const labels = useMemo(() => (doc ? footnotesIn(doc) : []), [doc]);
	const notes = useMemo(() => {
		const shown = labels.flatMap((label) => drawn.footnotes.filter((note) => note.label.toLowerCase() === label));
		return shown.length ? `${shown.map(({ label }) => `[^${label}]`).join(" ")}\n\n${shown.map(({ markdown }) => markdown).join("\n\n")}${drawn.addresses}` : "";
	}, [drawn, labels]);
	const drawPart = (part: DocPart, host: HTMLElement): ReactNode => {
		const { at, kind, markdown } = part;
		if (kind === "code") return <CodeTools onRun={run} part={part} />;
		if (kind === "callout") return <CalloutTitle onRun={run} part={part} />;
		if (kind === "html") return markdown;
		if (kind === "footnoteReference") {
			const label = footnoteLabel(markdown);
			return (
				<sup>
					<a
						data-footnote={label}
						data-footnote-ref=""
						href={`#user-content-fn-${encodeURIComponent(label)}`}
					>
						{labels.indexOf(label) + 1}
					</a>
				</sup>
			);
		}
		const shown = <Drawn draw={drawn.draw} markdown={markdown.includes("[") && kind === "block" ? markdown + drawn.addresses : markdown} />;
		if (kind !== "block") return shown;
		return (
			<>
				{shown}
				<Button
					aria-label={t("artifacts.docs.edit")}
					// oxlint-disable-next-line shadcn/no-restyle -- the block's edit button shows on hover or focus, over the block's own content
					className="absolute right-1.5 bottom-1.5 z-1 bg-background opacity-0 transition-opacity group-hover/kept:opacity-100 focus-visible:opacity-100"
					onClick={() => {
						const place = at();
						const current = place === undefined ? null : sessionRef.current?.view.state.doc.nodeAt(place);
						if (current) setSourceEdit({ kind: "part", node: current, anchor: host });
					}}
					size="icon-sm"
					title={t("artifacts.docs.edit")}
					type="button"
					variant="quiet"
				>
					<Pencil aria-hidden="true" className="size-icon-sm" />
				</Button>
			</>
		);
	};

	return (
		<MediaGalleryProvider>
			<div
				className="relative pb-24"
				onClick={(event) => {
					// In the text itself the editor opens a link; this is for what is drawn in or under it.
					const link = event.target instanceof Element ? event.target.closest('[data-part] a[href^="#"], .doc-footnotes a[href^="#"]') : null;
					if (!link || !hostRef.current) return;
					event.preventDefault();
					scrollToPart(hostRef.current, link.getAttribute("href")!.slice(1));
				}}
			>
				<div ref={hostRef} />
				{notes ? (
					<div
						className="markdown-body ao-markdown ao-document doc-footnotes"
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
				{Array.from(parts, ([host, part]) => createPortal(drawPart(part, host), host, host.dataset.part))}
				{editor && state ? (
					<>
						<DocMenus asking={asking} editor={editor} onEdit={(node) => {
							let at = editor.view.state.selection.from;
							editor.view.state.doc.descendants((each, pos) => { if (each === node) at = pos; });
							setSourceEdit({ kind: "part", node, anchor: anchorAt(editor.view, at) });
						}} onRun={run} state={state} />
						<DocTools onRun={run} state={state} />
						{sourceEdit ? <SourceEditor draw={(markdown) => <Drawn draw={drawn.draw} markdown={markdown} />} edit={sourceEdit} onClose={() => setSourceEdit(null)} onGone={(node) => {
							const gone = placeOfPart(editor.view.state.doc, node) < 0;
							if (gone) toast(t("artifacts.editText.failed"), t("artifacts.docs.notSavedDetail"));
							return gone;
						}} onRun={run} /> : null}
					</>
				) : null}
			</div>
		</MediaGalleryProvider>
	);
}

/** Where a place in the document shows, for what opens beside it. */
function anchorAt(view: EditorView, at: number): SourceEdit["anchor"] {
	const dom = view.nodeDOM(at);
	if (dom instanceof HTMLElement) return dom;
	const { bottom, left, top } = view.coordsAtPos(at);
	const rect = new DOMRect(left, top, 0, bottom - top);
	return { getBoundingClientRect: () => rect };
}

function writeOn(view: EditorView): void {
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

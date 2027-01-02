import type { Node } from "prosemirror-model";
import { CALLOUTS, calloutOf } from "./doc-schema";
import type { EditorView, NodeView, NodeViewConstructor, ViewMutationRecord } from "prosemirror-view";

/** A part of the document drawn as the Markdown view draws it, into an element of the editor's. */
export type DocPart = { kind: string; markdown: string; node: Node; at: () => number | undefined };
export type DocParts = { set: (host: HTMLElement, part: DocPart) => void; remove: (host: HTMLElement) => void };

let drawnParts = 0;

class PartView implements NodeView {
	readonly dom: HTMLElement;

	constructor(private node: Node, private readonly parts: DocParts, private readonly partOf: (node: Node) => DocPart) {
		this.dom = document.createElement(node.isInline ? "span" : "div");
		this.dom.className = node.isInline ? "doc-editor__inline" : "doc-editor__kept group/kept";
		this.dom.contentEditable = "false";
		this.dom.dataset.part = String(drawnParts += 1);
		parts.set(this.dom, partOf(node));
	}

	update(node: Node): boolean {
		if (node.type !== this.node.type) return false;
		if (!node.eq(this.node)) this.parts.set(this.dom, this.partOf(node));
		this.node = node;
		return true;
	}

	/** Its own buttons and links work: opening a picture, copying code, moving around a diagram. */
	stopEvent(event: Event): boolean {
		return !event.type.startsWith("drag") && event.type !== "drop" && event.target instanceof Element && Boolean(event.target.closest("button, a, input"));
	}

	ignoreMutation(): boolean {
		return true;
	}

	destroy(): void {
		this.parts.remove(this.dom);
	}
}

class ItemView implements NodeView {
	readonly dom = document.createElement("li");
	readonly contentDOM: HTMLElement;
	private readonly box: HTMLInputElement | null = null;

	constructor(node: Node, view: EditorView, getPos: () => number | undefined, label: string) {
		if (node.attrs.checked === null) {
			this.contentDOM = this.dom;
			return;
		}
		const box = document.createElement("input");
		box.type = "checkbox";
		box.contentEditable = "false";
		box.checked = node.attrs.checked;
		box.setAttribute("aria-label", label);
		box.addEventListener("change", () => {
			const at = getPos();
			if (at !== undefined) view.dispatch(view.state.tr.setNodeAttribute(at, "checked", box.checked));
		});
		this.box = box;
		this.contentDOM = document.createElement("div");
		this.dom.className = "doc-editor__check";
		this.dom.append(box, this.contentDOM);
	}

	update(node: Node): boolean {
		if (node.type.name !== "list_item" || (node.attrs.checked === null) !== (this.box === null)) return false;
		if (this.box) this.box.checked = node.attrs.checked;
		return true;
	}

	stopEvent(event: Event): boolean {
		return this.box !== null && event.target === this.box;
	}

	ignoreMutation(mutation: ViewMutationRecord): boolean {
		return mutation.type !== "selection" && !this.contentDOM.contains(mutation.target);
	}
}

/** A block written in as usual, with something of the app's own beside its text. */
class FramedView implements NodeView {
	readonly dom = document.createElement("div");
	readonly contentDOM: HTMLElement;
	private readonly tools = document.createElement("div");

	constructor(private node: Node, private readonly parts: DocParts, private readonly partOf: (node: Node) => DocPart, private readonly draw: (dom: HTMLElement, node: Node) => void, holder: HTMLElement, content = holder) {
		this.contentDOM = content;
		this.tools.contentEditable = "false";
		this.tools.dataset.part = String(drawnParts += 1);
		this.dom.append(this.tools, holder);
		draw(this.dom, node);
		parts.set(this.tools, partOf(node));
	}

	update(node: Node): boolean {
		if (!node.sameMarkup(this.node) || node.textContent !== this.node.textContent) {
			if (node.type !== this.node.type || (node.attrs.alert === null) !== (this.node.attrs.alert === null)) return false;
			this.draw(this.dom, node);
			this.parts.set(this.tools, this.partOf(node));
		}
		this.node = node;
		return true;
	}

	stopEvent(event: Event): boolean {
		return event.target instanceof globalThis.Node && this.tools.contains(event.target);
	}

	ignoreMutation(mutation: ViewMutationRecord): boolean {
		return mutation.type !== "selection" && !this.contentDOM.contains(mutation.target);
	}

	destroy(): void {
		this.parts.remove(this.tools);
	}
}

class QuoteView implements NodeView {
	readonly dom = document.createElement("blockquote");
	readonly contentDOM = this.dom;
	update = (node: Node) => node.type.name === "blockquote" && node.attrs.alert === null;
}

/** The frame the Markdown view puts around a table. */
class TableView implements NodeView {
	readonly dom = document.createElement("div");
	readonly contentDOM: HTMLElement;

	constructor() {
		this.dom.className = "markdown-table board-scrollbar";
		this.contentDOM = this.dom.appendChild(document.createElement("table")).appendChild(document.createElement("tbody"));
	}
}

export function docNodeViews(parts: DocParts, imageMarkdown: (image: Node) => string, taskLabel: string): Record<string, NodeViewConstructor> {
	const partOf = (at: () => number | undefined) => (node: Node): DocPart => ({ kind: node.attrs.kind ?? "block", markdown: node.attrs.markdown, node, at });
	return {
		blockquote: (node, _view, getPos) => (node.attrs.alert === null ? new QuoteView() : new FramedView(
			node, parts, (now) => ({ kind: "callout", markdown: now.attrs.alert, node: now, at: getPos }),
			(dom, now) => {
				dom.classList.add("markdown-alert");
				for (const kind of CALLOUTS) dom.classList.toggle(`markdown-alert-${kind}`, kind === (calloutOf(now) ?? "note"));
			},
			document.createElement("div"),
		)),
		code_block: (node, _view, getPos) => {
			const pre = document.createElement("pre");
			pre.className = "markdown-code";
			const code = document.createElement("code");
			code.spellcheck = false;
			pre.append(code);
			return new FramedView(node, parts, (now) => ({ kind: "code", markdown: now.attrs.info, node: now, at: getPos }), (dom) => dom.classList.add("doc-editor__code", "group/code"), pre, code);
		},
		image: (node, _view, getPos) => new PartView(node, parts, (image) => ({ kind: "image", markdown: imageMarkdown(image), node: image, at: getPos })),
		kept: (node, _view, getPos) => new PartView(node, parts, partOf(getPos)),
		kept_inline: (node, _view, getPos) => new PartView(node, parts, partOf(getPos)),
		list_item: (node, view, getPos) => new ItemView(node, view, getPos, taskLabel),
		table: () => new TableView(),
	};
}

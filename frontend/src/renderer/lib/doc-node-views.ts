import type { Node } from "prosemirror-model";
import type { EditorView, NodeView, NodeViewConstructor, ViewMutationRecord } from "prosemirror-view";

/** A part of the document drawn as the Markdown view draws it, into an element of the editor's. */
export type DocPart = { kind: string; markdown: string };
export type DocParts = { set: (host: HTMLElement, part: DocPart) => void; remove: (host: HTMLElement) => void };

let drawnParts = 0;

class PartView implements NodeView {
	readonly dom: HTMLElement;

	constructor(private node: Node, private readonly parts: DocParts, private readonly partOf: (node: Node) => DocPart, label?: string) {
		this.dom = document.createElement(node.isInline ? "span" : "div");
		this.dom.className = node.isInline ? "doc-editor__inline" : "doc-editor__kept";
		this.dom.contentEditable = "false";
		this.dom.dataset.part = String(drawnParts += 1);
		if (label) this.dom.title = label;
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

export function docNodeViews(parts: DocParts, imageMarkdown: (image: Node) => string, labels: { kept: string; task: string }): Record<string, NodeViewConstructor> {
	const partOf = ({ attrs }: Node): DocPart => ({ kind: attrs.kind ?? "block", markdown: attrs.markdown });
	return {
		image: (node) => new PartView(node, parts, (image) => ({ kind: "image", markdown: imageMarkdown(image) })),
		kept: (node) => new PartView(node, parts, partOf, labels.kept),
		kept_inline: (node) => new PartView(node, parts, partOf),
		list_item: (node, view, getPos) => new ItemView(node, view, getPos, labels.task),
	};
}

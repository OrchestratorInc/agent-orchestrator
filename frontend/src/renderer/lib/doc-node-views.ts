import DOMPurify from "dompurify";
import type { Node } from "prosemirror-model";
import type { EditorView, NodeView, NodeViewConstructor, ViewMutationRecord } from "prosemirror-view";

type Labels = { caption: string; kept: string; task: string };

/** An address as the page itself would load it. */
function onPage(src: string, page: string): string {
	try {
		return new URL(src, page).href;
	} catch {
		return "";
	}
}

function showImage(image: HTMLImageElement, node: Node, page: string): void {
	const src = onPage(node.attrs.src as string, page);
	if (image.src !== src) image.src = src;
	image.alt = (node.attrs.alt as string | null) ?? "";
}

class InlineImageView implements NodeView {
	readonly dom = document.createElement("img");

	constructor(node: Node, private readonly page: string) {
		showImage(this.dom, node, page);
	}

	update(node: Node): boolean {
		if (node.type.name !== "image") return false;
		showImage(this.dom, node, this.page);
		return true;
	}
}

class FigureView implements NodeView {
	readonly dom = document.createElement("figure");
	readonly contentDOM = document.createElement("figcaption");
	private readonly image = document.createElement("img");

	constructor(node: Node, private readonly page: string, caption: string) {
		this.contentDOM.dataset.placeholder = caption;
		this.dom.append(this.image, this.contentDOM);
		this.show(node);
	}

	private show(node: Node) {
		showImage(this.image, node, this.page);
		this.contentDOM.toggleAttribute("data-empty", !node.childCount);
	}

	update(node: Node): boolean {
		if (node.type.name !== "figure") return false;
		this.show(node);
		return true;
	}

	ignoreMutation(mutation: ViewMutationRecord): boolean {
		return mutation.type !== "selection" && (mutation.type === "attributes" || !this.contentDOM.contains(mutation.target));
	}
}

class CheckItemView implements NodeView {
	readonly dom = document.createElement("li");
	readonly contentDOM = document.createElement("div");
	private readonly box = document.createElement("input");

	constructor(node: Node, view: EditorView, getPos: () => number | undefined, label: string) {
		this.dom.className = "doc-editor__check";
		this.box.type = "checkbox";
		this.box.contentEditable = "false";
		this.box.setAttribute("aria-label", label);
		this.box.addEventListener("change", () => {
			const at = getPos();
			if (at === undefined || !view.editable) return;
			view.dispatch(view.state.tr.setNodeAttribute(at, "checked", this.box.checked));
		});
		this.dom.append(this.box, this.contentDOM);
		this.box.disabled = !view.editable;
		this.box.checked = node.attrs.checked === true;
	}

	update(node: Node): boolean {
		if (node.type.name !== "check_item") return false;
		this.box.checked = node.attrs.checked === true;
		return true;
	}

	stopEvent(event: Event): boolean {
		return event.target === this.box;
	}

	ignoreMutation(mutation: ViewMutationRecord): boolean {
		return mutation.type !== "selection" && !this.contentDOM.contains(mutation.target);
	}
}

/** A block the editor cannot change, drawn without anything of the agent's that could act or reach out of its box. */
class KeptView implements NodeView {
	readonly dom = document.createElement("div");

	constructor(node: Node, page: string, label: string) {
		this.dom.className = "doc-editor__kept";
		this.dom.contentEditable = "false";
		this.dom.title = label;
		const content = DOMPurify.sanitize(node.attrs.html as string, {
			FORBID_ATTR: ["class", "id", "name", "srcset", "tabindex", "contenteditable"],
			FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "dialog"],
			RETURN_DOM_FRAGMENT: true,
		});
		for (const element of content.querySelectorAll("img[src]")) element.setAttribute("src", onPage(element.getAttribute("src")!, page));
		if (content.textContent?.trim() || content.querySelector("img, svg, video, audio")) this.dom.append(content);
		else this.dom.textContent = label;
	}

	update(): boolean {
		return false;
	}

	ignoreMutation(): boolean {
		return true;
	}
}

export function docNodeViews(page: string, labels: Labels): Record<string, NodeViewConstructor> {
	return {
		check_item: (node, view, getPos) => new CheckItemView(node, view, getPos, labels.task),
		figure: (node) => new FigureView(node, page, labels.caption),
		image: (node) => new InlineImageView(node, page),
		kept: (node) => new KeptView(node, page, labels.kept),
	};
}

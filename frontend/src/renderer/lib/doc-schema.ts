import { defineMarkSpec, defineNodeSpec, union } from "@prosekit/core";
import type { MarkSpec, Node, NodeSpec, Schema } from "prosemirror-model";
import { tableNodes } from "prosemirror-tables";
import { isSystemBrowserLink } from "./external-link-policy";

const nodes: Record<string, NodeSpec> = {
	doc: { content: "block+" },
	paragraph: {
		content: "inline*",
		group: "block",
		parseDOM: [{ tag: "p" }],
		toDOM: () => ["p", 0],
	},
	heading: {
		attrs: { level: { default: 1 } },
		content: "inline*",
		defining: true,
		group: "block",
		parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
		toDOM: (node) => [`h${node.attrs.level}`, 0],
	},
	/** `alert`: the first line of a callout as the file has it, such as `[!NOTE]`, null for a quote. */
	blockquote: {
		attrs: { alert: { default: null } },
		content: "block+",
		defining: true,
		group: "block",
		parseDOM: [
			{ tag: "div[data-doc-alert]", contentElement: "[data-doc-alert-content]", getAttrs: (dom) => ({ alert: dom.getAttribute("data-doc-alert") }) },
			{ tag: "blockquote" },
		],
		toDOM: (node) => (node.attrs.alert === null ? ["blockquote", 0] : ["div", { "data-doc-alert": node.attrs.alert }, ["div", { "data-doc-alert-content": "" }, 0]]),
	},
	/** `info`: what the file has after the opening fence, starting with the language. */
	code_block: {
		attrs: { info: { default: "" } },
		code: true,
		content: "text*",
		defining: true,
		group: "block",
		marks: "",
		parseDOM: [{ tag: "pre", preserveWhitespace: "full" }],
		toDOM: () => ["pre", { class: "markdown-code" }, ["code", { spellcheck: "false" }, 0]],
	},
	horizontal_rule: {
		group: "block",
		parseDOM: [{ tag: "hr" }],
		toDOM: () => ["hr"],
	},
	/** `marker`: the character the file has its items start with, null for a list made here. `loose`: with empty lines between them. */
	bullet_list: {
		attrs: { marker: { default: null }, loose: { default: false } },
		content: "list_item+",
		group: "block",
		parseDOM: [{ tag: "ul" }],
		toDOM: (node) => ["ul", node.attrs.loose ? { "data-loose": "" } : {}, 0],
	},
	ordered_list: {
		attrs: { marker: { default: null }, loose: { default: false }, start: { default: 1 } },
		content: "list_item+",
		group: "block",
		parseDOM: [{ tag: "ol", getAttrs: (dom) => ({ start: Math.max(0, Number.parseInt(dom.getAttribute("start") ?? "1", 10) || 0) }) }],
		toDOM: (node) => ["ol", { ...(node.attrs.loose ? { "data-loose": "" } : {}), ...(node.attrs.start === 1 ? {} : { start: String(node.attrs.start) }) }, 0],
	},
	/** `checked`: null for an item with no checkbox. */
	list_item: {
		attrs: { checked: { default: null } },
		content: "block+",
		defining: true,
		parseDOM: [{
			tag: "li",
			getAttrs: (dom) => {
				const box = dom.getAttribute("data-doc-check") ?? dom.querySelector(":scope > input[type=checkbox], :scope > p > input[type=checkbox]")?.hasAttribute("checked").toString();
				return { checked: box === undefined ? null : box === "true" };
			},
		}],
		toDOM: (node) => ["li", node.attrs.checked === null ? {} : { "data-doc-check": String(node.attrs.checked) }, 0],
	},
	/** A part of the file the editor shows and moves but does not change. */
	kept: {
		atom: true,
		attrs: { markdown: {} },
		draggable: true,
		group: "block",
		parseDOM: [{ tag: "div[data-doc-kept]", priority: 60, getAttrs: (dom) => ({ markdown: dom.getAttribute("data-doc-kept") }) }],
		toDOM: (node) => ["div", { "data-doc-kept": node.attrs.markdown }],
	},
	text: { group: "inline" },
	/** `markdown`: how the file has it, null for one made here. */
	image: {
		attrs: { src: {}, alt: { default: "" }, title: { default: null }, markdown: { default: null } },
		draggable: true,
		group: "inline",
		inline: true,
		parseDOM: [{
			tag: "img[src]",
			getAttrs: (dom) => {
				const src = dom.getAttribute("src") ?? "";
				return /^(data|blob):/i.test(src) ? false : { src, alt: dom.getAttribute("alt") ?? "", title: dom.getAttribute("title") };
			},
		}],
		toDOM: (node) => ["img", { src: node.attrs.src, alt: node.attrs.alt, ...(node.attrs.title === null ? {} : { title: node.attrs.title }) }],
	},
	/** Something inside a line the editor shows and moves but does not change: a formula, a footnote's number, an HTML tag. */
	kept_inline: {
		atom: true,
		attrs: { kind: {}, markdown: {} },
		group: "inline",
		inline: true,
		parseDOM: [{ tag: "span[data-doc-kept-kind]", getAttrs: (dom) => ({ kind: dom.getAttribute("data-doc-kept-kind"), markdown: dom.getAttribute("data-doc-kept") }) }],
		toDOM: (node) => ["span", { "data-doc-kept-kind": node.attrs.kind, "data-doc-kept": node.attrs.markdown }],
	},
	hard_break: {
		group: "inline",
		inline: true,
		parseDOM: [{ tag: "br" }],
		selectable: false,
		toDOM: () => ["br"],
	},
};

const table = tableNodes({ cellAttributes: {}, cellContent: "paragraph", tableGroup: "block" });
nodes.table = table.table;
nodes.table_row = table.table_row;
/** Markdown has no cell over several rows or columns, so a pasted one comes in as a single cell. */
const cell = (spec: NodeSpec, tag: "td" | "th"): NodeSpec => ({
	...spec,
	attrs: { ...spec.attrs, align: { default: null } },
	parseDOM: [{ tag, getAttrs: (dom) => ({ align: /^(left|center|right)$/.exec(dom.style.textAlign || dom.getAttribute("align") || "")?.[0] ?? null }) }],
	toDOM: (node) => [tag, node.attrs.align ? { style: `text-align: ${node.attrs.align}` } : {}, 0],
});
nodes.table_cell = cell(table.table_cell, "td");
nodes.table_header = cell(table.table_header, "th");

const linkable = (href: string) => href.startsWith("#") || isSystemBrowserLink(href);

/** `open` and `close`: what the file has around the words, null for a mark made here. */
const marks: Record<string, MarkSpec> = {
	link: {
		attrs: { href: {}, title: { default: null }, open: { default: null }, close: { default: null } },
		inclusive: false,
		parseDOM: [{
			tag: "a[href]",
			getAttrs: (dom) => {
				const href = dom.getAttribute("href") ?? "";
				return linkable(href) ? { href } : false;
			},
		}],
		toDOM: (mark) => ["a", linkable(mark.attrs.href) ? { href: mark.attrs.href, title: mark.attrs.title ?? mark.attrs.href } : {}, 0],
	},
	strong: {
		attrs: { open: { default: null } },
		parseDOM: [
			{ tag: "strong" },
			{ tag: "b", getAttrs: (dom) => (/^(normal|400)$/.test(dom.style.fontWeight) ? false : null) },
			{ style: "font-weight", getAttrs: (value) => (/^(bold(er)?|[6-9]\d{2})$/.test(value) ? null : false) },
		],
		toDOM: () => ["strong", 0],
	},
	em: {
		attrs: { open: { default: null } },
		parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }],
		toDOM: () => ["em", 0],
	},
	strike: {
		attrs: { open: { default: null } },
		parseDOM: [{ tag: "s" }, { tag: "del" }, { tag: "strike" }],
		toDOM: () => ["s", 0],
	},
	code: {
		attrs: { open: { default: null } },
		code: true,
		parseDOM: [{ tag: "code" }],
		toDOM: () => ["code", { spellcheck: "false" }, 0],
	},
};

/** The document's nodes and marks for an editor, which then has `docSchema` as its schema. What comes last here is first there. */
export const docSpecs = union(
	...Object.entries(nodes).reverse().map(([name, spec]) => defineNodeSpec({ ...spec, name, topNode: name === "doc" })),
	...Object.entries(marks).reverse().map(([name, spec]) => defineMarkSpec({ ...spec, name })),
);

export const docSchema: Schema<string, string> = docSpecs.schema!;

export const CALLOUTS = ["note", "tip", "important", "warning", "caution"] as const;
export type Callout = (typeof CALLOUTS)[number];

export function calloutOf(node: Node): Callout | null {
	const found = /\w+/.exec((node.attrs.alert as string | null | undefined) ?? "")?.[0].toLowerCase();
	return CALLOUTS.find((each) => each === found) ?? null;
}

export function isListNode(node: Node): boolean {
	return node.type === docSchema.nodes.bullet_list || node.type === docSchema.nodes.ordered_list;
}

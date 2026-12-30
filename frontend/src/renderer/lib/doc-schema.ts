import { Schema, type MarkSpec, type Node, type NodeSpec } from "prosemirror-model";
import { tableNodes } from "prosemirror-tables";
import { isSystemBrowserLink } from "./external-link-policy";

/** Attributes the file gives an element that the editor has no use for, written back as they were. */
export type ExtraAttributes = Readonly<Record<string, string>> | null;

/** Inline elements kept as they are around their words. */
export const PLAIN_INLINE = new Set(["span", "sub", "sup", "mark", "small", "kbd", "abbr", "cite", "q", "time", "var", "samp", "ins"]);
export const STRONG_TAGS = new Set(["strong", "b"]);
export const EMPHASIS_TAGS = new Set(["em", "i"]);
export const STRIKE_TAGS = new Set(["s", "del", "strike"]);

const SHOWN_STYLE = /^(text-align|font-weight|font-style|text-decoration|text-decoration-line)$/;

/** What of an element's own attributes shows in the editor: never a class, a handler or a layout. */
function shown(extra: ExtraAttributes): Record<string, string> {
	const attributes: Record<string, string> = {};
	if (extra?.dir) attributes.dir = extra.dir;
	if (extra?.lang) attributes.lang = extra.lang;
	if (extra?.title) attributes.title = extra.title;
	const style = (extra?.style ?? "").split(";").map((each) => each.trim()).filter((each) => SHOWN_STYLE.test(each.slice(0, each.indexOf(":")).trim().toLowerCase()) && !/[()\\]/.test(each)).join("; ");
	if (style) attributes.style = style;
	return attributes;
}

const extra = { default: null };

/** Blocks the editor cannot change, by an id only this window knows, so a paste brings back one of its own and never markup from elsewhere. */
const keptBlocks = new Map<string, string>();

function keptId(html: string): string {
	for (const [id, each] of keptBlocks) if (each === html) return id;
	const id = crypto.randomUUID();
	keptBlocks.set(id, html);
	return id;
}

const nodes: Record<string, NodeSpec> = {
	doc: { content: "block+" },
	/** `bare`: true for text the file has straight in its list item, cell or quote, false for a `<p>` there, null for either. */
	paragraph: {
		attrs: { bare: { default: null }, extra },
		content: "inline*",
		group: "block",
		parseDOM: [{ tag: "p" }],
		toDOM: (node) => ["p", shown(node.attrs.extra), 0],
	},
	heading: {
		attrs: { level: { default: 1 }, extra },
		content: "inline*",
		defining: true,
		group: "block",
		parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
		toDOM: (node) => [`h${node.attrs.level}`, shown(node.attrs.extra), 0],
	},
	blockquote: {
		attrs: { extra },
		content: "block+",
		defining: true,
		group: "block",
		parseDOM: [{ tag: "blockquote" }],
		toDOM: (node) => ["blockquote", shown(node.attrs.extra), 0],
	},
	code_block: {
		attrs: { coded: { default: true }, codeExtra: extra, extra },
		code: true,
		content: "text*",
		defining: true,
		group: "block",
		marks: "",
		parseDOM: [{ tag: "pre", preserveWhitespace: "full" }],
		toDOM: () => ["pre", ["code", { spellcheck: "false" }, 0]],
	},
	horizontal_rule: {
		attrs: { extra },
		group: "block",
		parseDOM: [{ tag: "hr" }],
		toDOM: () => ["hr"],
	},
	/** A picture on its own, with its caption as content. `bare`: the file has only its `<img>`. */
	figure: {
		attrs: { src: {}, alt: { default: null }, bare: { default: false }, imageExtra: extra, captionExtra: extra, extra },
		content: "inline*",
		draggable: true,
		group: "block",
		isolating: true,
		parseDOM: [{
			tag: "figure",
			getAttrs: (dom) => {
				const image = dom.querySelector("img");
				const src = image?.getAttribute("src");
				return src ? { src, alt: image?.getAttribute("alt") ?? null } : false;
			},
			contentElement: (dom: HTMLElement) => dom.querySelector("figcaption") ?? document.createElement("figcaption"),
		}],
		toDOM: (node) => ["figure", ["img", { src: node.attrs.src, ...(node.attrs.alt === null ? {} : { alt: node.attrs.alt }) }], ["figcaption", 0]],
	},
	check_list: {
		attrs: { extra },
		content: "check_item+",
		group: "block",
		parseDOM: [{ tag: "ul[data-doc-checks]", priority: 60 }],
		toDOM: (node) => ["ul", { ...shown(node.attrs.extra), "data-doc-checks": "" }, 0],
	},
	check_item: {
		attrs: { checked: { default: false }, extra },
		content: "paragraph block*",
		defining: true,
		parseDOM: [{ tag: "li[data-doc-check]", priority: 60, getAttrs: (dom) => ({ checked: dom.getAttribute("data-doc-check") === "true" }) }],
		toDOM: (node) => ["li", { ...shown(node.attrs.extra), "data-doc-check": String(node.attrs.checked) }, 0],
	},
	bullet_list: {
		attrs: { extra },
		content: "list_item+",
		group: "block",
		parseDOM: [{ tag: "ul" }],
		toDOM: (node) => ["ul", shown(node.attrs.extra), 0],
	},
	ordered_list: {
		attrs: { start: { default: 1 }, extra },
		content: "list_item+",
		group: "block",
		parseDOM: [{ tag: "ol", getAttrs: (dom) => ({ start: Number.parseInt(dom.getAttribute("start") ?? "1", 10) || 1 }) }],
		toDOM: (node) => ["ol", { ...shown(node.attrs.extra), ...(node.attrs.start === 1 ? {} : { start: String(node.attrs.start) }) }, 0],
	},
	list_item: {
		attrs: { extra },
		content: "paragraph block*",
		defining: true,
		parseDOM: [{ tag: "li" }],
		toDOM: (node) => ["li", shown(node.attrs.extra), 0],
	},
	/** A part of the file the editor shows and moves but does not change. */
	kept: {
		atom: true,
		attrs: { html: {} },
		draggable: true,
		group: "block",
		parseDOM: [{
			tag: "div[data-doc-kept]",
			priority: 60,
			getAttrs: (dom) => {
				const html = keptBlocks.get(dom.getAttribute("data-doc-kept") ?? "");
				return html === undefined ? false : { html };
			},
		}],
		toDOM: (node) => ["div", { "data-doc-kept": keptId(node.attrs.html) }],
	},
	text: { group: "inline" },
	image: {
		attrs: { src: {}, alt: { default: null }, extra },
		draggable: true,
		group: "inline",
		inline: true,
		parseDOM: [{ tag: "img[src]", getAttrs: (dom) => ({ src: dom.getAttribute("src"), alt: dom.getAttribute("alt") }) }],
		toDOM: (node) => ["img", { src: node.attrs.src, ...(node.attrs.alt === null ? {} : { alt: node.attrs.alt }) }],
	},
	hard_break: {
		group: "inline",
		inline: true,
		parseDOM: [{ tag: "br" }],
		selectable: false,
		toDOM: () => ["br"],
	},
};

const table = tableNodes({ cellAttributes: { extra }, cellContent: "block+", tableGroup: "block" });
/** `lead`: a caption and column widths, as the file has them. */
nodes.table = { ...table.table, attrs: { extra, lead: { default: "" } }, toDOM: (node) => ["table", shown(node.attrs.extra), ["tbody", 0]] };
/** `section`: the thead, tbody or tfoot the file has the row in, null for none. */
nodes.table_row = { ...table.table_row, attrs: { extra, section: { default: null } } };
nodes.table_cell = table.table_cell;
nodes.table_header = table.table_header;

const linkable = (href: string) => href.startsWith("#") || isSystemBrowserLink(href);

const marks: Record<string, MarkSpec> = {
	link: {
		attrs: { href: {}, extra },
		inclusive: false,
		parseDOM: [{
			tag: "a[href]",
			getAttrs: (dom) => {
				const href = dom.getAttribute("href") ?? "";
				return linkable(href) ? { href } : false;
			},
		}],
		toDOM: (mark) => ["a", linkable(mark.attrs.href) ? { href: mark.attrs.href, title: mark.attrs.href } : {}, 0],
	},
	styled: {
		attrs: { tag: {}, extra },
		excludes: "",
		parseDOM: ["sub", "sup", "mark", "kbd"].map((tag) => ({ tag, attrs: { tag } })),
		toDOM: (mark) => [mark.attrs.tag, shown(mark.attrs.extra), 0],
	},
	strong: {
		attrs: { tag: { default: "strong" }, extra },
		parseDOM: [
			{ tag: "strong" },
			{ tag: "b", getAttrs: (dom) => (/^(normal|400)$/.test(dom.style.fontWeight) ? false : null) },
			{ style: "font-weight", getAttrs: (value) => (/^(bold(er)?|[6-9]\d{2})$/.test(value) ? null : false) },
		],
		toDOM: () => ["strong", 0],
	},
	em: {
		attrs: { tag: { default: "em" }, extra },
		parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }],
		toDOM: () => ["em", 0],
	},
	underline: {
		attrs: { extra },
		parseDOM: [{ tag: "u" }],
		toDOM: () => ["u", 0],
	},
	strike: {
		attrs: { tag: { default: "s" }, extra },
		parseDOM: [{ tag: "s" }, { tag: "del" }, { tag: "strike" }],
		toDOM: () => ["s", 0],
	},
	code: {
		attrs: { extra },
		code: true,
		parseDOM: [{ tag: "code" }],
		toDOM: () => ["code", { spellcheck: "false" }, 0],
	},
};

export const docSchema = new Schema({ marks, nodes });

export function isListNode(node: Node): boolean {
	return node.type === docSchema.nodes.bullet_list || node.type === docSchema.nodes.ordered_list || node.type === docSchema.nodes.check_list;
}

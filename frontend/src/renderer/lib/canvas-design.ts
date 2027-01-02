// Direct design edits on a canvas frame: a style or text change on one element,
// previewed on the frame drawn in the app (canvas-frame-document.ts) and saved
// by the app into the frame's source here, with no agent turn.
import { DESIGN_PROPS, type DesignStyle } from "./canvas-comments";

/** One element's edit: the styles to set ("" removes one), for an element holding text alone its text, and for an image its picture. */
export type DesignEdit = { path: string; tag: string; text?: string; src?: string; style: DesignStyle };

/** Font stacks the bar offers besides the page's own. */
export const DESIGN_FONTS: readonly { label: string; value: string }[] = [
	{ label: "Inter", value: "Inter, ui-sans-serif, system-ui, sans-serif" },
	{ label: "System", value: "system-ui, -apple-system, sans-serif" },
	{ label: "Helvetica", value: "\"Helvetica Neue\", Helvetica, Arial, sans-serif" },
	{ label: "Georgia", value: "Georgia, \"Times New Roman\", serif" },
	{ label: "Serif", value: "ui-serif, Georgia, serif" },
	{ label: "Mono", value: "ui-monospace, \"SF Mono\", Menlo, monospace" },
];

export const DESIGN_WEIGHTS = ["300", "400", "500", "600", "700", "800", "900"] as const;

/**
 * The element at a comments path (body>main:1>h1:1) in a parsed page, found
 * the way the canvas finds it on screen (canvas-frame-document.ts frameElementAt), or null.
 */
export function elementAtPath(doc: Document, path: string): Element | null {
	const steps = path.split(">");
	if (steps.shift() !== "body" || !doc.body) return null;
	let el: Element | null = doc.body;
	for (const step of steps) {
		const match = /^([a-z][a-z0-9-]*):([1-9][0-9]*)$/i.exec(step);
		if (!match || !el) return null;
		let n = Number(match[2]);
		let found: Element | null = null;
		for (let child: Element | null = el.firstElementChild; child; child = child.nextElementSibling) {
			if (child.localName === match[1]!.toLowerCase() && --n === 0) {
				found = child;
				break;
			}
		}
		el = found;
	}
	return el;
}

/**
 * The page with `edit` written into its source: the styles inline on the
 * element, and its text replaced when it holds text alone. Fails when the
 * source has no such element there: the page's script built or moved it, so
 * only the agent can change it.
 */
export function applyDesignEdit(html: string, edit: DesignEdit): { html: string } | { error: "missing" | "markup" } {
	const doc = new DOMParser().parseFromString(html, "text/html");
	const el = elementAtPath(doc, edit.path);
	if (!el || el.localName !== edit.tag) return { error: "missing" };
	if (edit.text !== undefined && el.childElementCount > 0) return { error: "markup" };
	const style = (el as HTMLElement).style;
	if (style) {
		for (const prop of DESIGN_PROPS) {
			const value = edit.style[prop];
			if (value === undefined) continue;
			if (value) style.setProperty(prop, value);
			else style.removeProperty(prop);
		}
		if (el.getAttribute("style") === "") el.removeAttribute("style");
	}
	if (edit.text !== undefined) el.textContent = edit.text;
	const doctype = doc.doctype ? `<!DOCTYPE ${doc.doctype.name}>\n` : "";
	return { html: `${doctype}${doc.documentElement.outerHTML}` };
}

/** Two edits of one element as one: the later one's values win. */
export function mergeDesignEdits(earlier: DesignEdit | null, later: DesignEdit): DesignEdit {
	if (!earlier || earlier.path !== later.path) return later;
	return { path: later.path, tag: later.tag, style: { ...earlier.style, ...later.style }, text: later.text ?? earlier.text, src: later.src ?? earlier.src };
}

/** A computed colour as #rrggbb for a colour input, or null when it is (nearly) transparent. */
export function colorToHex(color: string | undefined): string | null {
	const match = color ? /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(color.trim()) : null;
	if (!match) return color && /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : null;
	const alpha = match[4] === undefined ? 1 : match[4].endsWith("%") ? Number.parseFloat(match[4]) / 100 : Number(match[4]);
	if (alpha < 0.05) return null;
	return `#${[match[1], match[2], match[3]].map((part) => Math.round(Math.min(255, Number(part))).toString(16).padStart(2, "0")).join("")}`;
}

/** A computed font-family's first family, unquoted, to name it. */
export function firstFontFamily(family: string | undefined): string {
	const first = (family ?? "").split(",")[0]?.trim() ?? "";
	return first.replace(/^["']|["']$/g, "");
}

/** A computed px size as a whole number, or null. */
export function pxNumber(value: string | undefined): number | null {
	const match = value ? /^(-?[\d.]+)px$/.exec(value.trim()) : null;
	return match ? Math.round(Number(match[1])) : null;
}

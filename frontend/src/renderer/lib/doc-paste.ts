import { Fragment, Slice, type ResolvedPos } from "prosemirror-model";
import type { EditorView } from "prosemirror-view";
import { linkAddress, linkCommand } from "./doc-commands";
import { readDoc } from "./doc-file";
import { docSchema } from "./doc-schema";
import { docOf } from "./doc-session";

/** Pasted text as the Markdown it is. */
export function pastedText(text: string, _context?: ResolvedPos, plain = false): Slice | null {
	const read = plain ? null : readDoc(text);
	// Addresses and footnotes have no place in the document, so what has them comes in as it is.
	if (!read?.nodes.length || read.notes) return null;
	const [line] = read.nodes;
	if (/[\r\n]/.test(text) || line!.type !== docSchema.nodes.paragraph) return Slice.maxOpen(docOf(read).content);
	// The parser drops the spaces around a line, which part words here.
	const space = (found: RegExpExecArray | null) => (found?.[0] ? [docSchema.text(found[0])] : []);
	const words = Fragment.from([...space(/^\s+/.exec(text)), ...line!.content.content, ...space(/\s+$/.exec(text))]);
	return new Slice(Fragment.from(line!.type.create(null, words)), 1, 1);
}

/** Tags that say what the text is, as an editor's coloured lines do not. */
const MEANT = /<(?:h[1-6]|[uo]l|table|blockquote|pre|strong|b|em|i|s|del|a|code|img)\b|data-pm-slice/i;

/** An address pasted over words links them, and text only styled on the clipboard is read as Markdown. Neither when it is pasted as plain text. */
export function pastedMarkdown(view: EditorView, event: ClipboardEvent, _slice: Slice, plain: boolean): boolean {
	const text = event.clipboardData?.getData("text/plain") ?? "";
	const { $from, $to, empty } = view.state.selection;
	if (plain || !text || $from.parent.type.spec.code) return false;
	const address = !empty && $from.sameParent($to) && /^(https?:\/\/|mailto:)/i.test(text.trim()) ? linkAddress(text) : null;
	if (address) return linkCommand(address)(view.state, view.dispatch);
	const html = event.clipboardData?.getData("text/html") ?? "";
	const read = html !== "" && !MEANT.test(html) ? pastedText(text) : null;
	if (!read) return false;
	view.dispatch(view.state.tr.replaceSelection(read).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
	return true;
}

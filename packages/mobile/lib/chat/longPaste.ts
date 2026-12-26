import { MAX_ATTACHMENTS } from "./composerImages";
import { PASTED_TEXT_ID, type ComposerAttachment } from "./composerAttachments";

/** Pasted text this long is attached as a file, as on the desktop. */
export const PASTED_TEXT_ATTACHMENT_CHARS = 5000;
/** The most a message box holds. Text saved with a draft must fit Android's 2 MB storage row. */
export const COMPOSER_MAX_CHARS = 500_000;
/** The most pasted text one message holds as files, which are saved in one such row. */
const PASTED_TEXT_SAVED_MAX_BYTES = 1_500_000;

/**
 * The text one edit put in, and the draft without it. Nothing when the edit is
 * not a long paste, or when neither the text nor what was selected before it
 * says which characters were pasted.
 */
export function longPasteIn(before: string, after: string, selected?: { start: number; end: number }): { pasted: string; rest: string } | undefined {
	if (after.length - before.length < PASTED_TEXT_ATTACHMENT_CHARS) return undefined;
	const between = (start: number, end: number) => {
		const tail = before.slice(end);
		return start <= end && before.slice(0, start) === after.slice(0, start) && after.endsWith(tail)
			? { pasted: after.slice(start, after.length - tail.length), rest: before.slice(0, start) + tail }
			: undefined;
	};
	const known = selected && selected.end <= before.length ? between(selected.start, selected.end) : undefined;
	if (known) return known;
	let start = 0;
	while (start < before.length && before[start] === after[start]) start++;
	let end = before.length;
	while (end > 0 && before[end - 1] === after[after.length - 1 - (before.length - end)]) end--;
	return start === end ? between(start, end) : undefined;
}

/** A pasted file's name: its first line, by the desktop's rule. */
export function pastedTextFileName(text: string, taken: readonly string[]): string {
	const firstLine = text.split("\n").find((line) => line.trim()) ?? "";
	const base = Array.from(firstLine.replace(/[\\/\p{Cc}]/gu, " ").replace(/\s+/g, " ").trim()).slice(0, 60).join("").trim() || "pasted-text";
	for (let index = 1; ; index++) {
		const name = index === 1 ? `${base}.txt` : `${base} ${index}.txt`;
		if (!taken.includes(name)) return name;
	}
}

/** The attachment a long paste becomes, or nothing when the message can't take it as a file: then it stays in the box. */
export function pastedTextAttachment(pasted: string, attached: readonly ComposerAttachment[], maxBytes: number): ComposerAttachment | undefined {
	const bytes = new TextEncoder().encode(pasted).byteLength;
	const held = attached.reduce((sum, item) => item.id.startsWith(PASTED_TEXT_ID) ? sum + item.bytes : sum, 0);
	if (attached.length >= MAX_ATTACHMENTS || bytes > maxBytes || held + bytes > PASTED_TEXT_SAVED_MAX_BYTES) return undefined;
	const name = pastedTextFileName(pasted, attached.map((item) => item.name));
	return { id: `${PASTED_TEXT_ID}${Date.now()}`, kind: "resource", name, bytes, resource: { uri: `mobile-attachment://${encodeURIComponent(name)}`, name, mimeType: "text/plain", text: pasted } };
}

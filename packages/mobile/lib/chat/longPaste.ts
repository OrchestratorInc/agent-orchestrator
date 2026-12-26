import { MAX_ATTACHMENTS } from "./composerImages";
import type { ComposerAttachment } from "./composerAttachments";

/** Pasted text this long is attached as a file, as on the desktop. */
export const PASTED_TEXT_ATTACHMENT_CHARS = 5000;
/** The most a message box holds. Text saved with a draft must fit Android's 2 MB storage row. */
export const COMPOSER_MAX_CHARS = 500_000;

/** The text one edit put in, and the draft without it; nothing when the edit is not a long paste. */
export function longPasteIn(before: string, after: string): { pasted: string; rest: string } | undefined {
	if (after.length - before.length < PASTED_TEXT_ATTACHMENT_CHARS) return undefined;
	let start = 0;
	while (start < before.length && before[start] === after[start]) start++;
	let end = 0;
	while (end < before.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
	return { pasted: after.slice(start, after.length - end), rest: after.slice(0, start) + after.slice(after.length - end) };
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
	if (attached.length >= MAX_ATTACHMENTS || bytes > maxBytes) return undefined;
	const name = pastedTextFileName(pasted, attached.map((item) => item.name));
	return { id: `pasted-text-${Date.now()}`, kind: "resource", name, bytes, resource: { uri: `mobile-attachment://${encodeURIComponent(name)}`, name, mimeType: "text/plain", text: pasted } };
}

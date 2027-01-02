type Tell = { text: string; detail?: string };

const squeezed = (text: string) => text.replace(/\s+/g, "");
const LIST_OR_HEADING_MARKS = /^(?:#{1,6}|[-*+]|\d+[.)])$/;

/** What is left of `text` after its first `count` characters that are not whitespace. */
function restAfter(text: string, count: number): string {
	let at = 0;
	for (let left = count; left > 0 && at < text.length; at += 1) if (!/\s/.test(text[at]!)) left -= 1;
	return text.slice(at).trim();
}

/**
 * A tell as the orchestrator wrote it, with the routine results it passes on after it. The daemon records it split
 * into a headline, which it may cut short, and the rest. `replies` are what its turn said, in order and without tags.
 * Undefined when the two halves already read as written, or when they are not exactly the end of those replies.
 */
export function wholeTell({ text, detail = "" }: Tell, replies: readonly string[]): string | undefined {
	const rest = squeezed(detail);
	const heads = (text.endsWith("…") ? [text, text.slice(0, -1)] : [text]).map(squeezed).filter(Boolean);
	let written = "";
	for (let index = replies.length - 1; index >= 0; index -= 1) {
		const reply = replies[index]!.trim();
		if (!reply) continue;
		written = written ? `${reply}\n\n${written}` : reply;
		const said = squeezed(written);
		for (const head of heads) {
			for (let at = said.indexOf(head); at >= 0; at = said.indexOf(head, at + 1)) {
				const lead = said.slice(0, at);
				const tail = said.slice(at + head.length);
				const moved = rest.startsWith(lead + tail) ? lead + tail : LIST_OR_HEADING_MARKS.test(lead) && rest.startsWith(tail) ? tail : undefined;
				if (moved === undefined) continue;
				const whole = [written, restAfter(detail, moved.length)].filter(Boolean).join("\n\n");
				return whole === [text, detail].filter(Boolean).join("\n\n") ? undefined : whole;
			}
		}
	}
	return undefined;
}

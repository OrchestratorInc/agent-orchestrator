// The place a comment is on, quoted at the start of its body: `> line` per
// line, a blank line, then the comment. It is a fallback for viewers that do
// not show an anchor's quote or excerpt; the anchor stays the source of truth.
// A viewer that does show the anchor's place reads the body with
// readArtifactBodyQuote, so the place is not shown twice. It says no more than
// the anchor's excerpt: a body stays as it is when the file is published again,
// so text taken out of the file would still be read there. Only for the whole
// page (path "body") and an element with no text, described in the excerpt: any
// other anchor is on text the page can point at.

import {
	ARTIFACT_COMMENT_MAX_BODY_LENGTH,
	ARTIFACT_COMMENT_MAX_EXCERPT_LENGTH,
	artifactAnchorExcerpt,
	artifactCommentLength,
	normalizeArtifactAnchorText,
	type ArtifactCommentAnchor,
} from "./types";

/** Starts the description of a picked element with no text: `the picked image "Revenue chart"`. */
export const PICKED_ELEMENT_PREFIX = "the picked ";

const CUT = "…";
const BLOCK = /^((?:> [^\n]*\n)+)\n/;
/** A body with a cut quote is about this close to the limit: the quote filled what the comment left. */
const CUT_SLACK = 64;

const block = (text: string) => `> ${text.replace(/\n/g, "\n> ")}\n\n`;

/** The comment with the start of `quote` before it, as much as an anchor's excerpt holds. */
export function writeArtifactBodyQuote(quote: string, comment: string): string {
	if (artifactCommentLength(quote) <= ARTIFACT_COMMENT_MAX_EXCERPT_LENGTH) return writeWholeQuote(quote, comment);
	const start = artifactAnchorExcerpt(quote).trimEnd();
	return writeWholeQuote(start === normalizeArtifactAnchorText(quote) ? start : start + CUT, comment);
}

/** The body with all of `quote` where it has the start of it, past the body limit if it takes that: to show, not to write. Any other body as it is. */
export function restoreArtifactBodyQuote(quote: string, body: string): string {
	const comment = body.replace(BLOCK, "");
	return comment !== body && writeArtifactBodyQuote(quote, comment) === body ? block(quote) + comment : body;
}

/** The comment with `quote` before it. The quote is cut to fit the body limit (or left out), never the comment. */
function writeWholeQuote(quote: string, comment: string): string {
	const room = ARTIFACT_COMMENT_MAX_BODY_LENGTH - artifactCommentLength(comment);
	if (artifactCommentLength(block(quote)) <= room) return block(quote) + comment;
	const characters = [...quote];
	const cutTo = (count: number) => {
		const text = characters.slice(0, count).join("").trimEnd();
		return text ? block(text + CUT) : "";
	};
	// The longest start that fits: each of its lines costs its marker too.
	let fits = 0;
	for (let low = 1, high = characters.length; low <= high;) {
		const middle = (low + high) >> 1;
		if (artifactCommentLength(cutTo(middle)) <= room) {
			fits = middle;
			low = middle + 1;
		} else high = middle - 1;
	}
	return cutTo(fits) + comment;
}

/** An excerpt cut inside a character, as an earlier app could, ends in half of one. */
const wholeCharacters = (text: string) => text.replace(/[\uD800-\uDBFF\uFFFD]$/, "").trimEnd();

/** Whether `excerpt` was taken from the start of `text`, by this app or an earlier one (which cut before collapsing whitespace). */
export function isArtifactExcerptOf(excerpt: string, text: string): boolean {
	const wanted = wholeCharacters(normalizeArtifactAnchorText(excerpt));
	if (!wanted) return false;
	return wanted === wholeCharacters(artifactAnchorExcerpt(text))
		|| wanted === wholeCharacters(normalizeArtifactAnchorText(text.trim().slice(0, ARTIFACT_COMMENT_MAX_EXCERPT_LENGTH)));
}

/** Whether an anchor's place is quoted in the body: the whole page's is, and a described element's. */
const quotedInBody = (anchor: ArtifactCommentAnchor) => (anchor.path === "body" || anchor.excerpt.startsWith(PICKED_ELEMENT_PREFIX)) && (anchor.kind === undefined || anchor.kind === "element");

/**
 * The quote a body starts with and the comment after it, when that quote is
 * its anchor's own place; null for any other body, so a quote someone typed
 * stays part of their comment.
 */
export function readArtifactBodyQuote(anchor: ArtifactCommentAnchor, body: string): { quote: string; comment: string } | null {
	if (!quotedInBody(anchor)) return null;
	const found = BLOCK.exec(body);
	if (!found) return null;
	const comment = body.slice(found[0].length);
	const quote = found[1]!.slice(2, -1).replace(/\n> /g, "\n");
	// An earlier app wrote all of it.
	if (anchor.quote) return [writeArtifactBodyQuote, writeWholeQuote].some((write) => write(anchor.quote!, comment) === body) ? { quote: anchor.quote, comment } : null;
	const start = quote.endsWith(CUT) ? quote.slice(0, -CUT.length) : "";
	if (start && start === wholeCharacters(anchor.excerpt)) return { quote: start, comment };
	if (isArtifactExcerptOf(anchor.excerpt, quote)) return { quote, comment };
	// Cut to fit: it and the excerpt are both starts of the same text, and the longer one says more.
	if (!quote.endsWith(CUT) || body.length < ARTIFACT_COMMENT_MAX_BODY_LENGTH - CUT_SLACK) return null;
	const cut = normalizeArtifactAnchorText(quote.slice(0, -CUT.length));
	const excerpt = wholeCharacters(normalizeArtifactAnchorText(anchor.excerpt));
	if (!cut || !excerpt) return null;
	if (cut.startsWith(excerpt)) return { quote: quote.slice(0, -CUT.length), comment };
	return excerpt.startsWith(cut) ? { quote: excerpt, comment } : null;
}

/** The body for a thread's first comment edited to `comment`, which was read without its place's quote. */
export function editArtifactBodyQuote(anchor: ArtifactCommentAnchor, before: string, comment: string): string {
	const quote = quotedInBody(anchor) && anchor.quote ? anchor.quote : readArtifactBodyQuote(anchor, before)?.quote;
	return quote ? writeArtifactBodyQuote(quote, comment) : comment;
}

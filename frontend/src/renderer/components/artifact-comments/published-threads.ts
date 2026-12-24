import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import {
	ARTIFACT_COMMENT_EMPTY_TEXT_HASH,
	ARTIFACT_COMMENT_MAX_QUOTE_LENGTH,
	artifactAnchorExcerpt,
	artifactAnchorTextHash,
	artifactCommentAnchorKind,
	artifactCommentAnchorLabel,
	artifactCommentAuthorLabel,
	imageCommentAnchor,
	isArtifactCommentAnchor,
	isArtifactExcerptOf,
	PICKED_ELEMENT_PREFIX,
	readArtifactBodyQuote,
	videoCommentAnchor,
	writeArtifactBodyQuote,
	type ArtifactComment,
	type ArtifactCommentAnchor,
	type ArtifactCommentThread,
} from "../../../shared/artifact-comments";
import type { LocalArtifactThread } from "../../stores/artifact-comments-store";
import { artifactCommentsKind } from "./ArtifactComments";

/** The whole published page: a thread on text names it in its quote, not by an element of the page. */
const WHOLE_PAGE = { path: "body", tag: "body", textHash: ARTIFACT_COMMENT_EMPTY_TEXT_HASH } as const;
const isTable = (path: string) => /\.(csv|tsv)$/i.test(path);

/** A text file's published page draws each line as a span of one code block. */
const TEXT_LINE_PATH = "body>main:1>pre:1>code:1>span:";

/** The whole of a published file: a picture's page shows comments on the picture only, a video's at a moment only. */
function wholeFileAnchor(path: string, excerpt = ""): ArtifactCommentAnchor {
	switch (artifactCommentsKind(path)) {
		case "image": return imageCommentAnchor({ x: 0, y: 0, w: 1, h: 1 });
		case "video": return videoCommentAnchor(0);
		default: return { ...WHOLE_PAGE, excerpt };
	}
}

/** Blank at either end, by the link's measure too: it also counts U+0085 as blank. */
const EDGE_BLANK = /^[\s\u0085]+|[\s\u0085]+$/gu;

/** A selection as the link takes it: with no NUL, which the link refuses, and no blank at either end. */
function linkQuote(text: string): string {
	const kept = [...text.replaceAll("\0", "").replace(EDGE_BLANK, "")].slice(0, ARTIFACT_COMMENT_MAX_QUOTE_LENGTH);
	return kept.join("").replace(EDGE_BLANK, "");
}

function quoteAnchor(text: string): ArtifactCommentAnchor {
	const quote = linkQuote(text);
	return quote ? { ...WHOLE_PAGE, excerpt: artifactAnchorExcerpt(quote), quote } : { ...WHOLE_PAGE, excerpt: "" };
}

/** Text on the published page; a picture or video has none to point at. */
function textAnchor(path: string, text: string): ArtifactCommentAnchor {
	const kind = artifactCommentsKind(path);
	return kind === "image" || kind === "video" ? wholeFileAnchor(path) : quoteAnchor(text);
}

/** A picked element with no text on an HTML page; null when the link would not find it there, or not surely. */
async function elementAnchor(place: Extract<ArtifactCommentPlace, { kind: "described" }>, file: string): Promise<ArtifactCommentAnchor | null> {
	if (!place.path || artifactCommentsKind(file) !== "html") return null;
	// The link's page names every tag in lower case.
	const path = place.path.toLowerCase();
	// Only an SVG has text that does not show, which a page from an earlier app does not tell.
	const text = place.linkText ?? (/>svg:/.test(path) ? null : "");
	if (text === null) return null;
	const anchor = { path, tag: path.split(">").pop()!.split(":")[0]!, textHash: await artifactAnchorTextHash(text), excerpt: artifactAnchorExcerpt(place.where) };
	return isArtifactCommentAnchor(anchor) ? anchor : null;
}

/** Where a thread started on the file goes on its published link. */
export async function publishedAnchor(place: ArtifactCommentPlace, path: string): Promise<ArtifactCommentAnchor> {
	switch (place.kind) {
		case "media": return place.anchor;
		case "selection": return textAnchor(path, place.quote);
		case "described": return (await elementAnchor(place, path)) ?? wholeFileAnchor(path, artifactAnchorExcerpt(place.where));
		case "file": return wholeFileAnchor(path);
		case "line": {
			// A table's page draws rows, not lines: the row's text says where.
			if (isTable(path)) return place.code ? quoteAnchor(place.code) : wholeFileAnchor(path);
			// A page's or picture's source line is not on its published page: it goes on the whole of it.
			if (artifactCommentsKind(path) !== "text") return wholeFileAnchor(path);
			// A range is found by its first line, as the page's anchors are; the lines say how far it runs.
			const code = (place.code ?? "").split("\n")[0] ?? "";
			return {
				path: `${TEXT_LINE_PATH}${place.line}`, tag: "span", textHash: await artifactAnchorTextHash(code), excerpt: artifactAnchorExcerpt(code),
				kind: "lines", lines: { start: place.line, end: place.endLine ?? place.line },
			};
		}
	}
}

/** The text a place on a picture's or video's source points at. */
function sourceText(place: ArtifactCommentPlace): string | null {
	switch (place.kind) {
		case "selection": return place.quote;
		case "line": return place.code ?? null;
		case "described": return place.where;
		default: return null;
	}
}

/**
 * A new thread on the published link: where it goes and its first comment.
 * A picture's or video's page shows comments only on the picture or a moment,
 * and a page's source lines are not on the page, so a comment on source goes on
 * the whole file, quoting the source in its comment. Selected text and a picked
 * element are quoted there too, for viewers that do not show the anchor's. Only
 * the start of a long quote goes there: this computer keeps the rest.
 */
export async function publishedThreadFor(place: ArtifactCommentPlace, path: string, body: string): Promise<{ anchor: ArtifactCommentAnchor; body: string }> {
	const anchor = await publishedAnchor(place, path);
	const kind = artifactCommentsKind(path);
	const source = kind === "image" || kind === "video" || (place.kind === "line" && (kind === "markdown" || kind === "html"));
	const quoted = source ? sourceText(place)?.trim() : anchor.quote ?? (place.kind === "described" ? place.where.replaceAll("\0", "").trim() : undefined);
	return { anchor, body: quoted ? writeArtifactBodyQuote(quoted, body) : body };
}

/** A thread on the whole page with no quote in its anchor: an older version's, or one an earlier app moved to the link. */
function wholePagePlace(anchor: ArtifactCommentAnchor, first: ArtifactComment | undefined): ArtifactCommentPlace {
	const body = first?.body ?? "";
	const text = readArtifactBodyQuote(anchor, body)?.quote;
	if (text) return text.startsWith(PICKED_ELEMENT_PREFIX) ? { kind: "described", where: text } : { kind: "selection", quote: text };
	// An earlier app put a whole-file comment's own text in the excerpt.
	if (!anchor.excerpt || isArtifactExcerptOf(anchor.excerpt, body)) return { kind: "file" };
	if (anchor.excerpt.startsWith(PICKED_ELEMENT_PREFIX)) return { kind: "described", where: anchor.excerpt };
	// Once that text was edited or deleted, the excerpt may be the old comment: the file's text it is not known to be.
	return first?.editedAt || first?.deleted ? { kind: "file" } : { kind: "selection", quote: anchor.excerpt };
}

/** Where a published thread is on the file, by its anchor and first comment; null for a kind this app does not know. */
export function publishedPlace(anchor: ArtifactCommentAnchor, first?: ArtifactComment): ArtifactCommentPlace | null {
	const kind = artifactCommentAnchorKind(anchor);
	if (kind === null) return null;
	if (kind === "image" || kind === "video") return { kind: "media", anchor };
	if (kind === "lines") {
		if (!anchor.lines) return null;
		if (anchor.tag === "tr") return { kind: "described", where: artifactCommentAnchorLabel(anchor) ?? "" };
		const { start, end } = anchor.lines;
		return { kind: "line", line: start, ...(end > start ? { endLine: end } : {}), ...(anchor.excerpt ? { code: anchor.excerpt } : {}) };
	}
	if (anchor.quote) return { kind: "selection", quote: anchor.quote };
	if (anchor.path === WHOLE_PAGE.path) return wholePagePlace(anchor, first);
	if (anchor.excerpt && !anchor.excerpt.startsWith(PICKED_ELEMENT_PREFIX)) return { kind: "selection", quote: anchor.excerpt };
	// The path leads to it only on the version of the page it was picked on.
	const where = readArtifactBodyQuote(anchor, first?.body ?? "")?.quote ?? (anchor.excerpt || `${PICKED_ELEMENT_PREFIX}${anchor.tag}`);
	return { kind: "described", where, path: anchor.path };
}

/** The thread as this app shows it: its first comment without the quote of its place, which is shown apart. */
export function publishedThreadShown(thread: ArtifactCommentThread): ArtifactCommentThread {
	const [first, ...replies] = thread.comments;
	const read = first ? readArtifactBodyQuote(thread.anchor, first.body) : null;
	return first && read ? { ...thread, comments: [{ ...first, body: read.comment }, ...replies] } : thread;
}

/** A published thread as the file's thread views draw it, each comment with its author. */
export function publishedThreadAsLocal(thread: ArtifactCommentThread): LocalArtifactThread | null {
	const place = publishedPlace(thread.anchor, thread.comments[0]);
	if (!place || thread.comments.length === 0) return null;
	return {
		id: thread.id,
		place,
		createdAt: thread.createdAt,
		...(thread.status === "resolved" ? { resolvedAt: thread.resolvedAt ?? thread.updatedAt } : {}),
		comments: publishedThreadShown(thread).comments.map((comment) => ({
			id: comment.id, body: comment.deleted ? "" : comment.body, createdAt: comment.createdAt, author: artifactCommentAuthorLabel(comment.author),
			...(comment.editedAt ? { editedAt: comment.editedAt } : {}),
		})),
	};
}

import { fileMediaKind } from "../../lib/file-media";
import { officeKind, type OfficeKind } from "../../lib/office-files";
import type { ConversationContentSummary } from "../../types/conversation";

// These are AO-owned prompt suffixes, not general markdown. Chat and spawn used
// slightly different wording, and older conversations used "Attached images";
// accepting every shipped form lets the transcript improve without rewriting
// its durable history.
const ATTACHMENT_REFERENCE_BLOCK =
	/(?:^|\n\n)(?:Attached files \(read these files in the workspace(?: for context)?\)|Attached images \(read these files in the workspace for visual context\)):\n((?:- [^\n]+(?:\n|$))+)$/;
const REFERENCE_BLOCKS_PER_MESSAGE = 2;
export const STAGED_ATTACHMENT_PATH = /^\.ao\/attachments\/(?:attachment|image)-[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const IMAGE_ATTACHMENT_PATH = /\.(?:png|jpe?g|gif|webp|bmp)$/i;

// Agent sends carry the original basename alongside the generated path.
// Only the path may identify bytes. The label is for display and Save.
function stagedReference(line: string): { path: string; name?: string } | undefined {
	const marker = " (name ";
	const at = line.indexOf(marker);
	const path = at < 0 ? line : line.slice(0, at);
	if (!STAGED_ATTACHMENT_PATH.test(path)) return;
	if (at < 0) return { path };
	if (!line.endsWith(")")) return;
	try {
		const name: unknown = JSON.parse(line.slice(at + marker.length, -1));
		if (typeof name !== "string" || !name.trim() || name === "." || name === ".." || /[/\\\p{Cc}]/u.test(name)) return;
		return { path, name };
	} catch {
		return;
	}
}

export function stagedAttachmentParts(text: string): { body: string; attachments: string[]; names?: Record<string, string> } {
	let body = text;
	let attachments: string[] = [];
	let names: Record<string, string> | undefined;
	for (let block = 0; block < REFERENCE_BLOCKS_PER_MESSAGE; block++) {
		const match = ATTACHMENT_REFERENCE_BLOCK.exec(body);
		if (!match?.[1]) break;
		const refs = match[1].trimEnd().split("\n").map((line) => stagedReference(line.slice(2)));
		// Only reinterpret paths AO itself stages. A user can write an identically
		// worded example about docs/screenshot.png; that prose must remain untouched.
		if (!refs.every((ref) => ref !== undefined)) break;
		for (const { path, name } of refs) {
			if (name !== undefined) (names ??= {})[path] = name;
		}
		attachments = [...refs.map(({ path }) => path), ...attachments];
		// The match begins at the generated separator, so slicing at its index
		// removes only AO-owned text and preserves the authored body byte-for-byte.
		body = body.slice(0, match.index);
	}
	return names ? { body, attachments, names } : { body, attachments };
}

/**
 * A composer image is recorded as a staged path and, usually, a native block.
 * Listing both would show it twice, so as many blocks are hidden as there are
 * staged images; any more are pictures no path names and stay visible.
 */
export function contentBesideStagedImages(text: string, content: ConversationContentSummary[]): ConversationContentSummary[] {
	let staged = stagedAttachmentParts(text).attachments.filter((path) => IMAGE_ATTACHMENT_PATH.test(path)).length;
	return content.filter((item) => item.type !== "image" || staged-- <= 0);
}

/**
 * Tell the agent to open the attached files. Mirrors the wording spawn uses for a task
 * brief, so the same instruction reaches the agent whether a file was attached at
 * spawn or mid-conversation.
 */
export function withAttachmentReferences(text: string, paths: string[], names?: Readonly<Record<string, string>>): string {
	if (paths.length === 0) return text;
	const lead = text.trim() === "" ? "" : `${text}\n\n`;
	const line = (path: string) => names?.[path] === undefined ? `- ${path}` : `- ${path} (name ${JSON.stringify(names[path])})`;
	return `${lead}Attached files (read these files in the workspace):\n${paths.map(line).join("\n")}`;
}

// The extension the daemon gives a file sent with a new task, by MIME type
// (extensionForMimeType in the session controller): its preferred ones, then a
// common one from Go's table, then ".<subtype>". Go's table comes partly from the
// OS, so only types whose answer is the same everywhere are listed; any other
// file's tile takes the daemon's name once its message lands.
const SPAWN_ATTACHMENT_EXTENSIONS: Record<string, string> = {
	"image/jpeg": ".jpg",
	"image/jpg": ".jpg",
	"text/plain": ".txt",
	"video/quicktime": ".mov",
	"video/mp4": ".mp4",
	"image/png": ".png",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"image/svg+xml": ".svg",
	"image/bmp": ".bmp",
	"image/heic": ".heic",
	"application/pdf": ".pdf",
	"application/json": ".json",
	"application/zip": ".zip",
	"text/csv": ".csv",
	"text/markdown": ".md",
	"text/x-markdown": ".md",
	"text/html": ".html",
	"text/css": ".css",
	"text/javascript": ".js",
	"application/javascript": ".js",
	"application/xml": ".xml",
	"text/xml": ".xml",
	"application/gzip": ".gz",
	"application/x-gzip": ".gz",
	"application/x-tar": ".tar",
};

function spawnAttachmentExtension(mimeType: string): string {
	const type = mimeType.trim().toLowerCase();
	const known = SPAWN_ATTACHMENT_EXTENSIONS[type];
	if (known) return known;
	const subtype = type.split("/")[1]?.split("+")[0];
	return subtype ? `.${subtype}` : ".bin";
}

/** Where a file still uploading is drawn from, named with the extension the daemon will give it. */
export function pendingAttachmentPath(id: string, mimeType: string): string {
	return `.ao/attachments/attachment-pending-${id.replace(/[^A-Za-z0-9._-]/g, "")}${spawnAttachmentExtension(mimeType)}`;
}

/**
 * The workspace paths the daemon gives files sent with a new task, in order:
 * .ao/attachments/attachment-1.png, attachment-2.pdf… A new chat's first
 * message lists them before the session exists, so its tiles show at once.
 */
export function spawnAttachmentPaths(mimeTypes: readonly string[]): string[] {
	return mimeTypes.map((mimeType, index) => `.ao/attachments/attachment-${index + 1}${spawnAttachmentExtension(mimeType)}`);
}

/** A new task's brief as the daemon records it, with the files sent along listed under it. */
export function withSpawnAttachmentReferences(text: string, paths: readonly string[]): string {
	if (paths.length === 0) return text;
	const lead = text.trim() === "" ? text : `${text}\n\n`;
	return `${lead}Attached files (read these files in the workspace for context):${paths.map((path) => `\n- ${path}`).join("")}`;
}

export function attachmentName(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

/** A file's type as its name gives it, for a chip whose name may truncate. */
export function attachmentTypeLabel(name: string): string | undefined {
	return /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toUpperCase();
}

export function formatAttachmentSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * One size for anything attached to a sent message, so a mixed row lines up: the
 * height of an image tile and the width of the widest one. Text on top, a pill below.
 */
export const ATTACHMENT_TILE_CLASS = "relative flex h-16 w-32 min-w-0 select-none flex-col justify-between overflow-hidden break-all rounded-md border border-border bg-interactive-hover p-2 text-left text-caption leading-tight text-muted-foreground";

/** A tile's type tag: a tiny control, so slightly rounded rather than a pill (DESIGN.md radius). */
export const ATTACHMENT_TILE_PILL_CLASS = "inline-flex h-4 shrink-0 items-center rounded-xs border border-border px-1.5 text-caption whitespace-nowrap";

/**
 * An opaque fill for whatever covers a tile. `bg-background` is clear in a
 * translucent window, which let the name card show through a text preview, so
 * this uses the solid copy of the canvas; an opaque window resolves to the same color.
 */
export const ATTACHMENT_TILE_SOLID_FILL_CLASS = "bg-[var(--solid-bg-primary,var(--color-bg-primary))]";

/** The type pill laid over a preview: solid, so it reads on any frame. */
export const ATTACHMENT_TILE_OVERLAY_PILL_CLASS = `pointer-events-none absolute bottom-1.5 left-1.5 text-foreground ${ATTACHMENT_TILE_SOLID_FILL_CLASS}`;

export type AttachmentPreviewKind = "video" | "pdf" | "text" | "audio" | OfficeKind | TextDocumentKind;

/** Documents with no viewer of their own, shown as their text (lib/document-text). */
export type TextDocumentKind = "odt" | "rtf" | "epub";

export function textDocumentKind(path: string): TextDocumentKind | undefined {
	return /\.(odt|rtf|epub)$/i.exec(path)?.[1].toLowerCase() as TextDocumentKind | undefined;
}

const TEXT_PREVIEW_PATH = /\.(?:txt|md|mdx|json|jsonl|yaml|yml|toml|ini|conf|log|xml|css|js|jsx|ts|tsx|sql|sh|py|go|rs|diff|patch|csv|tsv)$/i;
const SOURCE_PREVIEW_PATH = /\.(?:html?|xhtml|scss|sass|less|mjs|cjs|mts|cts|vue|svelte|c|cc|cpp|cxx|h|hh|hpp|hxx|m|mm|cs|java|kt|kts|scala|gradle|swift|dart|php|lua|pl|r|bash|zsh|fish|ps1|bat|graphql|proto|tf|env|properties|cfg|jsonc|json5|ndjson|geojson|rst|tex|srt|vtt)$|(?:^|\/)(?:\.env\.[\w.-]+|Dockerfile|Makefile)$/i;

/** How the app can show this file, if it can. HTML shows as source: rendering it needs an isolated origin. */
export function attachmentPreviewKind(path: string): AttachmentPreviewKind | undefined {
	const media = fileMediaKind(path);
	if (media === "video" || media === "pdf" || media === "audio") return media;
	return officeKind(path) ?? textDocumentKind(path) ?? (TEXT_PREVIEW_PATH.test(path) || SOURCE_PREVIEW_PATH.test(path) ? "text" : undefined);
}

const SECRET_FILE = /\.env$|(?:^|\/)(?:\.env|credentials|secrets?)\.[^/]+$/i;

/** Whether a tile may show how a document begins. A file that usually holds secrets is read only when it is opened. */
export function showsContentsOnTile(path: string): boolean {
	return !SECRET_FILE.test(path);
}

export function attachmentURL(apiBaseUrl: string, sessionId: string, path: string): string {
	const route = `/api/v1/sessions/${encodeURIComponent(sessionId)}/preview/files/${path
		.split("/")
		.map(encodeURIComponent)
		.join("/")}`;
	return apiBaseUrl ? `${apiBaseUrl.replace(/\/+$/, "")}${route}` : route;
}

// A staged image path written into the prose itself: the composer's inline image
// chip serializes to exactly this, so the agent can tell which image a sentence
// is about.
// The lookbehind keeps a longer path such as `/wt/.ao/attachments/...` whole.
const INLINE_IMAGE_PATH = /(?<!\/)\.ao\/attachments\/(?:attachment|image)-[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|bmp)(?!\.?[A-Za-z0-9_-])/gi;

/** Whether a staged path is one the inline-image renderers can read back out of prose. */
export function isInlineImagePath(path: string): boolean {
	const segments = splitInlineImagePaths(path);
	return segments.length === 1 && segments[0]?.path === path;
}

export type InlineImageSegment = { text: string; path?: undefined } | { path: string; text?: undefined };

/** Split prose around inline staged image paths, optionally only those `keep` accepts. */
export function splitInlineImagePaths(text: string, keep: (path: string) => boolean = () => true): InlineImageSegment[] {
	const segments: InlineImageSegment[] = [];
	let last = 0;
	for (const match of text.matchAll(INLINE_IMAGE_PATH)) {
		if (!keep(match[0])) continue;
		if (match.index > last) segments.push({ text: text.slice(last, match.index) });
		segments.push({ path: match[0] });
		last = match.index + match[0].length;
	}
	if (last < text.length) segments.push({ text: text.slice(last) });
	return segments;
}

/**
 * Text with one inline image taken out, as removing its chip would: the path goes
 * with one following space, so the words around it don't double-space.
 */
export function removeInlineImagePath(text: string, path: string): string {
	return text
		.split("\n")
		.map((line) => {
			let kept = "";
			let afterImage = false;
			for (const segment of splitInlineImagePaths(line, (candidate) => candidate === path)) {
				if (segment.path !== undefined) afterImage = true;
				else {
					kept += afterImage && segment.text.startsWith(" ") ? segment.text.slice(1) : segment.text;
					afterImage = false;
				}
			}
			return kept;
		})
		.join("\n");
}

/**
 * A message that is nothing but its attached images keeps no prose, since the
 * reference block already names them. Anything else is sent exactly as written:
 * a path the user typed is their text, and only the composer can tell a stale
 * chip from it (see the editor's pruneImages).
 */
export function proseBesideImages(text: string, attached: string[]): string {
	const onlyImages = splitInlineImagePaths(text).every((segment) =>
		segment.path === undefined ? segment.text.trim() === "" : attached.includes(segment.path));
	return onlyImages ? "" : text;
}

/** A message body for one-line surfaces: its inline images, numbered in `images` order, read as `[Image N]`. */
export function labelInlineImages(body: string, images: string[], label: (index: number) => string = (index) => `Image ${index}`): string {
	if (images.length === 0) return body;
	return splitInlineImagePaths(body, (path) => images.includes(path))
		.map((segment) => segment.path === undefined ? segment.text : `[${label(images.indexOf(segment.path) + 1)}]`)
		.join("");
}

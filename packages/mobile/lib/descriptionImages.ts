import { inlineRuns, splitFences } from "./chat/automationMessages";
import { CODE_SPAN, githubSegments, type GitHubSegment, type KeepImage } from "./chat/githubHtml";
import { tableCells, tableDivider } from "./chat/markdownBlocks";

/**
 * A PR description's screenshots, read out of its Markdown so the page can draw
 * them in place. The text is the PR author's, so an image only loads by itself
 * from GitHub, which tells its author nothing about who looked; one anywhere
 * else names its host and waits for a tap.
 */

export type DescriptionImage = {
	url: string;
	/** The author's alt text, "" when it says nothing. */
	alt: string;
	/** What the description writes it under: its table column, and any words in its cell. */
	caption: string;
	host: string;
	/** Hosted by GitHub, so it loads without asking. */
	trusted: boolean;
};

export type DescriptionPart =
	| { kind: "text"; text: string }
	/** Images that read as one line: a table row's, or several written side by side. */
	| { kind: "images"; images: DescriptionImage[] };

/** A screenshot narrower than a third of the page can't be read. */
const MAX_COLUMNS = 3;

// Nested first, so `[![alt](src)](href)` is read whole. A target may be in <>, and may carry a title.
const TARGET = String.raw`\(\s*<?([^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)`;
const IMAGE = new RegExp(String.raw`\[!\[([^[\]\n]*)\]${TARGET}\]\([^\s()]*\)|!\[([^[\]\n]*)\]${TARGET}`, "g");

/** An image's address if the page may load it at all, and whether GitHub hosts it. */
export function imageAddress(src: string): { url: string; host: string; trusted: boolean } | undefined {
	let url: URL;
	try {
		url = new URL(src);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || url.username || url.password || !url.hostname) return undefined;
	const host = url.hostname.toLowerCase();
	const trusted = !url.port && (host.endsWith(".githubusercontent.com")
		|| (host === "github.com" && /^\/(?:user-attachments\/assets\/|[^/]+\/[^/]+\/(?:assets|raw|blob)\/)/.test(url.pathname)));
	// The parsed address, not the text: the loader must reach the host just checked.
	return { url: url.href, host: url.port ? `${host}:${url.port}` : host, trusted };
}

// A linked image elsewhere is a badge ("Open in …"): its words already link where it points.
const keepImage: KeepImage = (src, linked) => {
	const address = imageAddress(src);
	return !!address && (address.trusted || !linked);
};

/** `truncated` is a body the machine cut short, perhaps inside a tag or an image: half of one would read as text. */
export function descriptionSegments(body: string, truncated = false): GitHubSegment[] {
	return githubSegments(truncated ? dropCutMarkup(body) : body, keepImage);
}

function dropCutMarkup(body: string): string {
	const tag = body.lastIndexOf("<");
	if (tag >= 0 && /^<[a-z!/][^>]*$/i.test(body.slice(tag))) return body.slice(0, tag);
	const image = body.lastIndexOf("![");
	return image >= 0 && /^!\[[^\]\n]*(?:\](?:\([^)\n]*)?)?$/.test(body.slice(image)) ? body.slice(0, image) : body;
}

// What GitHub and phones fill in when the author wrote nothing.
const alt = (label: string) => /^(?:image|img|screenshot|alt text)?$/i.test(label.trim()) ? "" : label.trim();
/** Longer than this is prose, drawn above the pictures rather than squeezed under one. */
const MAX_CAPTION = 300;
const words = (markdown: string) => inlineRuns(markdown.slice(0, MAX_CAPTION)).map((run) => run.text).join("").replace(/[*_]{2,}/g, "").replace(/\s+/g, " ").trim();
// List, quote and heading marks, emphasis and dashes with nothing left between them.
const isBlank = (text: string) => /^(?:n\/?a)?$/i.test(text.replace(/[\s>#*_+|~.\u2013\u2014-]+/g, ""));
const isEmptyItem = (line: string) => isBlank(line) || /^\d{1,9}[.)]$/.test(line.trim());

/** One line's images, and the line without them. */
function takeImages(line: string): { images: DescriptionImage[]; rest: string } {
	const images: DescriptionImage[] = [];
	if (!line.includes("![")) return { images, rest: line };
	const spans: string[] = [];
	const rest = line.replace(CODE_SPAN, (span) => `\u0000${spans.push(span) - 1}\u0000`)
		.replace(IMAGE, (match, linkedAlt: string | undefined, linkedSrc: string | undefined, plainAlt: string | undefined, plainSrc: string | undefined) => {
			const address = imageAddress((linkedSrc ?? plainSrc)!);
			if (!address || (linkedSrc !== undefined && !address.trusted)) return match;
			images.push({ ...address, alt: alt(linkedAlt ?? plainAlt ?? ""), caption: "" });
			return "";
		})
		.replace(/\u0000(\d+)\u0000/g, (_token, index: string) => spans[Number(index)]!);
	return { images, rest };
}

const join = (...captions: string[]) => captions.filter(Boolean).join(" · ");

/** A Markdown run's text and its images, in the order they are written. */
export function descriptionParts(markdown: string): DescriptionPart[] {
	if (!markdown.includes("![")) return [{ kind: "text", text: markdown }];
	const parts: DescriptionPart[] = [];
	const text: string[] = [];
	const flush = () => {
		const value = text.join("\n").replace(/^\n+|\s+$/g, "");
		if (value) parts.push({ kind: "text", text: value });
		text.length = 0;
	};
	const draw = (images: DescriptionImage[]) => {
		flush();
		// Four side by side are two pairs (a before and after on each platform), not four slivers.
		const columns = images.length > MAX_COLUMNS ? 2 : images.length;
		for (let at = 0; at < images.length; at += columns) parts.push({ kind: "images", images: images.slice(at, at + columns) });
	};
	splitFences(markdown).forEach((piece, pieceIndex) => {
		if (pieceIndex % 2 === 1) {
			text.push(piece);
			return;
		}
		const lines = piece.split("\n");
		for (let index = 0; index < lines.length; index++) {
			const line = lines[index]!;
			const headers = line.includes("|") && index + 1 < lines.length ? tableCells(line) : [];
			if (headers.length && tableDivider(lines[index + 1]!, headers.length)) {
				const head = [line, lines[index + 1]!];
				const rows: string[] = [];
				for (index += 2; index < lines.length && lines[index]!.includes("|") && lines[index]!.trim(); index++) rows.push(lines[index]!);
				index--;
				tableParts(head, headers, rows, text, draw);
				continue;
			}
			const { images, rest } = takeImages(line);
			if (!images.length) {
				text.push(line);
				continue;
			}
			if (!isEmptyItem(rest)) text.push(rest.replace(/[ \t]+$/, ""));
			draw(images);
		}
	});
	flush();
	return parts;
}

/** A table whose cells hold images, a row of images at a time; its other rows stay a table. */
function tableParts(head: string[], headers: string[], rows: string[], text: string[], draw: (images: DescriptionImage[]) => void): void {
	const cells = rows.map((row) => tableCells(row).map(takeImages));
	const top = headers.map(takeImages);
	// Images in the header row: the row under them is their captions.
	const captioned = top.some((cell) => cell.images.length > 0);
	if (!captioned && !cells.some((row) => row.some((cell) => cell.images.length > 0))) {
		text.push(...head, ...rows);
		return;
	}
	if (captioned) {
		const under = cells[0]?.every((cell) => !cell.images.length) ? cells.shift() : undefined;
		if (under) rows = rows.slice(1);
		// A column with no picture keeps its words, above the pictures as a row's are.
		top.forEach((cell, column) => {
			if (cell.images.length) return;
			const [name, value] = [cell.rest, under?.[column]?.rest ?? ""].map((rest) => isBlank(rest) ? "" : rest);
			if (name || value) text.push("", name && value ? `**${words(name)}:** ${value}` : name || value);
		});
		draw(top.flatMap((cell, column) => cell.images.map((image) => ({ ...image, caption: join(words(cell.rest), words(under?.[column]?.rest ?? "")) }))));
	}
	const pictured = headers.map((_header, column) => cells.some((row) => row[column]?.images.length));
	let table = false;
	cells.forEach((row, index) => {
		if (!row.some((cell) => cell.images.length)) {
			if (!table) text.push("", ...(captioned ? [head[1]!.replace(/[-:]+/g, " "), head[1]!] : head));
			text.push(rows[index]!);
			table = true;
			return;
		}
		table = false;
		const name = (column: number) => captioned ? "" : words(headers[column] ?? "");
		for (const [column, cell] of row.entries()) {
			if (isBlank(cell.rest) || (cell.images.length && cell.rest.length <= MAX_CAPTION)) continue;
			// Words where the other rows have a picture keep their column's name; a column of names needs none.
			text.push("", pictured[column] && name(column) ? `**${name(column)}:** ${cell.rest}` : cell.rest);
		}
		draw(row.flatMap((cell, column) => cell.images.map((image) => ({ ...image, caption: join(name(column), isBlank(cell.rest) || cell.rest.length > MAX_CAPTION ? "" : words(cell.rest)) }))));
	});
	if (table) text.push("");
}

/** Every image the description holds, once each, in reading order: what the full-screen viewer swipes through. */
export function descriptionImages(segments: readonly GitHubSegment[]): DescriptionImage[] {
	const seen = new Set<string>();
	const walk = (list: readonly GitHubSegment[]): DescriptionImage[] => list.flatMap((segment) => segment.kind === "details"
		? walk(segment.body)
		: descriptionParts(segment.text).flatMap((part) => part.kind === "images" ? part.images : []));
	return walk(segments).filter((image) => !seen.has(image.url) && seen.add(image.url));
}

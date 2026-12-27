/**
 * Refuses an Office file that would unpack to far more than it weighs before
 * any parser unpacks it: a 0.4 MB file can hold a 400 MB part.
 */

import type { OfficeKind } from "./office-files";
import { IMAGE_HEAD_BYTES, imagePixels } from "./image-size";
import { loadChunk } from "./office-chunk";

export type OfficeZipLimits = {
	entries: number;
	/** Everything in the archive. */
	total: number;
	/** The parts parsers hold as text and trees, which cost many times their size. */
	xml: number;
};

const MiB = 1024 * 1024;
/** A picture past this many pixels, 200 MB once decoded, is left out of the preview. */
export const MAX_IMAGE_PIXELS = 50_000_000;

/**
 * The most text read. Word draws only its first WORD_XML of it (cutWordDocument),
 * and Excel its first rows (lib/xlsx-model), so these only bound reading: a
 * workbook of 120 MiB took 1.2 GB. A presentation draws slides as they are
 * reached (lib/pptx-limits).
 */
export const OFFICE_ZIP_LIMITS: Record<OfficeKind, OfficeZipLimits> = {
	docx: { entries: 10_000, total: 200 * MiB, xml: 64 * MiB },
	pptx: { entries: 10_000, total: 200 * MiB, xml: 64 * MiB },
	xlsx: { entries: 10_000, total: 200 * MiB, xml: 128 * MiB },
};

/**
 * The text Word draws. Its pages are built whole, on the main thread, at about
 * 0.4 s and 150 MB per MiB of text; a longer document shows its start.
 */
export const WORD_XML = 8 * MiB;

/** The file is a readable archive, over a limit once unpacked. */
export class OfficeTooLargeError extends Error {
	readonly code: string = "OFFICE_TOO_LARGE_ERROR";
	constructor() {
		super("Office file too large to preview");
	}
}

class OfficeZipError extends Error {
	readonly code: string = "OFFICE_ZIP_ERROR";
}

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
const END_SIZE = 22;
const MAX_COMMENT = 0xffff;

type Entry = { compressed: number; method: number; name: string; offset: number; size: number };

/** Info-ZIP's Unicode Path field, a second name that JSZip reads in place of the entry's own. */
const UNICODE_PATH_FIELD = 0x7075;

/** Whether the extra fields at `at` give the entry a second name. Office never writes one. */
function namesItTwice(view: DataView, at: number, length: number): boolean {
	for (let field = at; field + 4 <= at + length; field += 4 + view.getUint16(field + 2, true)) {
		if (view.getUint16(field, true) === UNICODE_PATH_FIELD) return true;
	}
	return false;
}

/**
 * Whether JSZip would read the entry under another name: it drops a `.` or
 * empty segment and resolves a `..` one, so `word/document.xml/.` becomes
 * `word/document.xml`, which none of these checks would have seen. Office
 * never writes one; a folder's trailing slash is fine.
 */
function renamedOnLoad(name: string): boolean {
	const segments = name.split("/");
	return segments.some((segment, index) => segment === "." || segment === ".." || (segment === "" && index !== 0 && index !== segments.length - 1));
}

function readDirectory(bytes: Uint8Array): Entry[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let end = -1;
	for (let at = bytes.byteLength - END_SIZE; at >= Math.max(0, bytes.byteLength - END_SIZE - MAX_COMMENT); at -= 1) {
		if (view.getUint32(at, true) === END_OF_DIRECTORY) {
			end = at;
			break;
		}
	}
	if (end < 0) throw new OfficeZipError("Not a zip archive");
	const count = view.getUint16(end + 10, true);
	const size = view.getUint32(end + 12, true);
	let at = view.getUint32(end + 16, true);
	// Zip64 and prefixed archives are refused: no preview this small needs
	// them, and readers disagree about where their entries are.
	if (view.getUint32(end + 4, true) !== 0 || at + size !== end) throw new OfficeZipError("Unsupported zip layout");
	const entries: Entry[] = [];
	for (let index = 0; index < count; index += 1) {
		if (at + 46 > end || view.getUint32(at, true) !== DIRECTORY_ENTRY) throw new OfficeZipError("Corrupted zip directory");
		const nameLength = view.getUint16(at + 28, true);
		const extraLength = view.getUint16(at + 30, true);
		if (at + 46 + nameLength + extraLength > end) throw new OfficeZipError("Corrupted zip directory");
		// JSZip would read such an entry under its second name, which none of these checks see.
		if (namesItTwice(view, at + 46 + nameLength, extraLength)) throw new OfficeZipError("Unsupported zip entry");
		const encrypted = (view.getUint16(at + 8, true) & 1) !== 0;
		const method = view.getUint16(at + 10, true);
		if (encrypted || (method !== 0 && method !== 8)) throw new OfficeZipError("Unsupported zip entry");
		const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
		if (renamedOnLoad(name)) throw new OfficeZipError("Unsupported zip entry");
		entries.push({
			compressed: view.getUint32(at + 20, true),
			method,
			name,
			offset: view.getUint32(at + 42, true),
			size: view.getUint32(at + 24, true),
		});
		at += 46 + nameLength + extraLength + view.getUint16(at + 32, true);
	}
	// Entries past the count would be read by a parser that walks the whole directory.
	if (at !== end) throw new OfficeZipError("Corrupted zip directory");
	return entries;
}

/** A name parsers read as text. */
const TEXT_NAME = /\.(xml|rels|vml)$/i;

/**
 * Whether bytes begin like XML. A part counts as text when it begins like XML
 * or either of the archive's two names for it says it is: a relationship may
 * call any part the document, and parsers pick some parts by name, decoding
 * them whatever they hold. XML in UTF-16 counts too: its byte order mark, or
 * the zero byte of each character, comes before the `<`. Undefined until a
 * byte that is not white space, a zero byte or a UTF-8 byte order mark.
 */
function beginsLikeXml(bytes: Uint8Array): boolean | undefined {
	if (bytes.byteLength >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) return true;
	const first = bytes.find((byte) => byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x00 && byte !== 0xef && byte !== 0xbb && byte !== 0xbf);
	return first === undefined ? undefined : first === 0x3c;
}

/** What one entry holds: its bytes of XML, and whether it is a picture too large to show. */
type EntryCheck = { xml: number; oversized: boolean };

/**
 * Unpacks one entry, keeping only the start of a picture, and throws when it
 * holds more than its directory entry says, or more XML than there is room for.
 */
async function verifyEntry(bytes: Uint8Array, entry: Entry, xmlRoom: number, signal?: AbortSignal): Promise<EntryCheck> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (entry.offset + 30 > bytes.byteLength || view.getUint32(entry.offset, true) !== LOCAL_ENTRY) throw new OfficeZipError("Corrupted zip entry");
	const localNameLength = view.getUint16(entry.offset + 26, true);
	const localExtraLength = view.getUint16(entry.offset + 28, true);
	const start = entry.offset + 30 + localNameLength + localExtraLength;
	if (start + entry.compressed > bytes.byteLength) throw new OfficeZipError("Corrupted zip entry");
	if (namesItTwice(view, entry.offset + 30 + localNameLength, localExtraLength)) throw new OfficeZipError("Unsupported zip entry");
	// An archive that names an entry two ways is read differently by different readers.
	const localName = new TextDecoder().decode(bytes.subarray(entry.offset + 30, entry.offset + 30 + localNameLength));
	if (localName !== entry.name) throw new OfficeZipError("Corrupted zip entry");
	const packed = bytes.subarray(start, start + entry.compressed);
	let total = 0;
	const namedText = TEXT_NAME.test(entry.name);
	let looksXml: boolean | undefined;
	// The start of a part that does not begin like XML, whatever its name, to see whether it is a picture.
	let head: Uint8Array | undefined;
	const take = (chunk: Uint8Array) => {
		looksXml ??= beginsLikeXml(chunk);
		if (looksXml === false) {
			head ??= new Uint8Array(Math.min(entry.size, IMAGE_HEAD_BYTES));
			if (total < head.byteLength) head.set(chunk.subarray(0, head.byteLength - total), total);
		}
		total += chunk.byteLength;
		if (total > entry.size || ((namedText || looksXml !== false) && total > xmlRoom)) throw new OfficeTooLargeError();
	};
	const result = (): EntryCheck => ({
		xml: namedText || looksXml !== false ? total : 0,
		oversized: head !== undefined && (imagePixels(head.subarray(0, Math.min(total, head.byteLength))) ?? 0) > MAX_IMAGE_PIXELS,
	});
	if (entry.method === 0) {
		if (entry.size !== entry.compressed) throw new OfficeZipError("Corrupted zip entry");
		take(packed);
		return result();
	}
	const stream = new DecompressionStream("deflate-raw");
	const writer = stream.writable.getWriter();
	const written = writer.write(packed.slice()).then(() => writer.close());
	// A failure also rejects the read below, which is the one reported.
	written.catch(() => undefined);
	const reader = stream.readable.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return result();
		try {
			signal?.throwIfAborted();
			take(value);
		} catch (error) {
			void reader.cancel().catch(() => undefined);
			throw error;
		}
	}
}

/** What checkOfficeZip found: the pictures too large to show, and the bytes of text. */
export type OfficeZipCheck = { oversized: string[]; xml: number };

/**
 * Throws OfficeTooLargeError for an archive over the limits, and another
 * error for one that cannot be read. The declared sizes are checked first,
 * then each entry is unpacked once to see that it keeps to its size and how
 * much of it is XML.
 */
export async function checkOfficeZip(bytes: Uint8Array, limits: OfficeZipLimits, signal?: AbortSignal): Promise<OfficeZipCheck> {
	const entries = readDirectory(bytes);
	if (entries.length > limits.entries) throw new OfficeTooLargeError();
	if (entries.reduce((total, entry) => total + entry.size, 0) > limits.total) throw new OfficeTooLargeError();
	let xml = 0;
	const oversized: string[] = [];
	for (const entry of entries) {
		signal?.throwIfAborted();
		const check = await verifyEntry(bytes, entry, limits.xml - xml, signal);
		xml += check.xml;
		if (check.oversized) oversized.push(entry.name);
	}
	return { oversized, xml };
}

/** A transparent pixel, in place of a picture too large to show. */
const BLANK_PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="), (character) => character.charCodeAt(0));

/** Whether the UTF-16 code unit at `index` starts a pair that UTF-8 writes as one four-byte character. */
function startsPair(text: string, index: number, to: number): boolean {
	const code = text.charCodeAt(index);
	return code >= 0xd800 && code < 0xdc00 && index + 1 < to && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00;
}

/** The bytes of `text`, from `from` to `to`, in UTF-8. A lone surrogate takes three, as TextEncoder writes it. */
function utf8Length(text: string, from = 0, to = text.length): number {
	let bytes = 0;
	for (let index = from; index < to; index += 1) {
		const code = text.charCodeAt(index);
		if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (startsPair(text, index, to)) {
			bytes += 4;
			index += 1;
		} else bytes += 3;
	}
	return bytes;
}

/** Where the longest start of `text`, up to `to`, that fits in `bytes` of UTF-8 ends. */
function utf8End(text: string, bytes: number, to: number): number {
	let used = 0;
	let index = 0;
	while (index < to) {
		const code = text.charCodeAt(index);
		const pair = startsPair(text, index, to);
		const size = code < 0x80 ? 1 : code < 0x800 ? 2 : pair ? 4 : 3;
		if (used + size > bytes) break;
		used += size;
		index += pair ? 2 : 1;
	}
	return index;
}

/** Parts of XML that hold no elements, by how they begin and end. */
const NOT_ELEMENTS: Record<string, string> = { "<!--": "-->", "<?": "?>", "<![CDATA[": "]]>" };

/** XML without its comments; one that does not end leaves nothing after it. */
function withoutComments(xml: string): string {
	let kept = "";
	let at = 0;
	for (let open = xml.indexOf("<!--"); open >= 0; open = xml.indexOf("<!--", at)) {
		kept += xml.slice(at, open);
		const end = xml.indexOf("-->", open + 4);
		if (end < 0) return kept;
		at = end + 3;
	}
	return kept + xml.slice(at);
}

/**
 * A Word document's XML with its body cut after the last whole block (a
 * paragraph, table or the like) that fits in `room` bytes of UTF-8, keeping
 * its page settings. Undefined when it fits, or when its body cannot be found.
 */
export function cutWordDocument(xml: string, room: number): string | undefined {
	if (utf8Length(xml) <= room) return undefined;
	const open = /<([\w.-]+:)?body\b[^<>]*>/.exec(xml);
	if (!open) return undefined;
	const prefix = open[1] ?? "";
	const start = open.index + open[0].length;
	const close = xml.lastIndexOf(`</${prefix}body>`);
	if (close < start) return undefined;
	const tag = /<!--|<\?|<!\[CDATA\[|<(\/?)([^\s<>/!?]+)(?:\s[^<>]*?)?(\/?)>/g;
	// The body's own blocks, each ended at depth 0, in order until `until`,
	// stopping at the first that would end past it or at a stray closing tag.
	const blocks = function* (until: number): Generator<{ at: number; end: number; name: string }> {
		tag.lastIndex = start;
		let depth = 0;
		let at = start;
		let name = "";
		for (let match = tag.exec(xml); match && match.index < until; match = tag.exec(xml)) {
			if (match[1] === undefined) {
				const close = NOT_ELEMENTS[match[0]];
				const closed = xml.indexOf(close, match.index + match[0].length);
				if (closed < 0 || closed + close.length > until) return;
				tag.lastIndex = closed + close.length;
				continue;
			}
			const end = match.index + match[0].length;
			if (end > until) return;
			if (depth === 0) {
				at = match.index;
				name = match[2];
			}
			if (match[1] === "/") depth -= 1;
			else if (match[3] !== "/") depth += 1;
			if (depth < 0) return;
			if (depth === 0) yield { at, end, name };
		}
	};
	// The section settings that close the body: page size and margins. Only the
	// body's own last block counts, not one nested in it, such as the earlier
	// settings a tracked change keeps inside them.
	let last: { at: number; end: number; name: string } | undefined;
	for (const block of blocks(close)) last = block;
	const settings = last && last.name === `${prefix}sectPr` && xml.slice(last.end, close).trim() === "" ? xml.slice(last.at, close) : "";
	const end = settings && last ? last.at : close;
	const limit = utf8End(xml, room - utf8Length(xml, close) - utf8Length(settings), end);
	// The last place, up to the limit, between two of the body's own blocks.
	let boundary = start;
	for (const block of blocks(limit)) boundary = block.end;
	return xml.slice(0, boundary) + settings + xml.slice(close);
}

const OFFICE_DOCUMENT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";

/** An attribute's text with XML's character references read. */
function xmlText(value: string): string {
	const named: Record<string, string> = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' };
	return value.replace(/&(?:#x([\da-fA-F]+)|#(\d+)|(amp|apos|gt|lt|quot));/g, (reference, hex?: string, decimal?: string, name?: string) => {
		if (name) return named[name];
		const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
		return code <= 0x10ffff ? String.fromCodePoint(code) : reference;
	});
}

/**
 * The target of the main document in a package's `_rels/.rels`, as
 * docx-preview takes it: the first relationship typed exactly officeDocument
 * (it reads no other spelling), else Word's usual part. Undefined when that
 * relationship has no target.
 */
function mainDocumentTarget(rels: string | undefined): string | undefined {
	const attribute = (tag: string, name: string) => {
		const match = new RegExp(`\\s(?:[\\w.-]+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
		return match ? xmlText(match[1] ?? match[2]) : undefined;
	};
	const tags = withoutComments(rels ?? "").match(/<(?:[\w.-]+:)?Relationship\b[^<>]*>/g) ?? [];
	const relationship = tags.find((tag) => attribute(tag, "Type") === OFFICE_DOCUMENT);
	return relationship ? attribute(relationship, "Target") : "word/document.xml";
}

/** The archive prepared to draw, and whether its document was cut. */
export type PreparedOffice = { bytes: Uint8Array; cut: boolean };

/**
 * The archive with each picture too large to show replaced by a transparent
 * pixel, and a Word document over WORD_XML cut to its start. Unchanged when
 * there is nothing to do. The archive has passed checkOfficeZip.
 */
export async function prepareOffice(bytes: Uint8Array, kind: OfficeKind, check: OfficeZipCheck): Promise<PreparedOffice> {
	// Excel's pictures are not drawn, and its rows are cut by its reader.
	const pictures = kind === "xlsx" ? [] : check.oversized;
	const longWord = kind === "docx" && check.xml > WORD_XML;
	if (pictures.length === 0 && !longWord) return { bytes, cut: false };
	const { default: JSZip } = await loadChunk(() => import("jszip"));
	const zip = await JSZip.loadAsync(bytes);
	for (const name of pictures) {
		// Replacing a name JSZip does not know would add a file and leave the picture.
		if (!zip.file(name)) throw new OfficeZipError("Corrupted zip entry");
		zip.file(name, BLANK_PNG);
	}
	let cut = false;
	if (longWord) {
		// The part docx-preview draws as the document, found as it finds it. Left
		// uncut, a long one would be drawn whole.
		const target = mainDocumentTarget(await zip.file("_rels/.rels")?.async("string"));
		const path = target?.startsWith("/") ? target.slice(1) : target;
		const named = (name: string) => (Object.hasOwn(zip.files, name) ? zip.files[name] : undefined);
		const document = path === undefined ? undefined : (named(path) ?? named(path.replaceAll("/", "\\")));
		if (!document || document.dir) throw new OfficeTooLargeError();
		const raw = await document.async("uint8array");
		const xml = new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw);
		// The rest of the text is drawn too: headers, notes and comments. Both
		// sides are bytes, as checkOfficeZip counts them.
		const room = WORD_XML - (check.xml - raw.byteLength);
		if (room <= 0) throw new OfficeTooLargeError();
		const shorter = cutWordDocument(xml, room);
		if (shorter !== undefined) {
			zip.file(document.name, shorter);
			cut = true;
		} else if (utf8Length(xml) > room) {
			// Its body could not be found, so it cannot be cut.
			throw new OfficeTooLargeError();
		}
	}
	return { bytes: await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }), cut };
}

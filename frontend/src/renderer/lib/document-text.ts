import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { TextDocumentKind } from "../components/chat/messageAttachments";
import { readBoundedResponseBytes } from "../hooks/useSessionWorkspaceFiles";
import { loadChunk, OfficeChunkError } from "./office-chunk";
import { MAX_OFFICE_BYTES } from "./office-files";
import { checkOfficeZip, OfficeTooLargeError, type OfficeZipLimits } from "./office-zip";

const MiB = 1024 * 1024;
/** The parts are parsed whole on the main thread, so less text is taken than from Office files. */
const ZIP_LIMITS: OfficeZipLimits = { entries: 10_000, total: 200 * MiB, xml: 32 * MiB };

export type DocumentText = { text: string; more: boolean };

/** Read, but damaged, protected, or not what its name says. */
export class DocumentUnreadableError extends AoError {
	constructor(reason: string, options?: ErrorOptions) {
		super("DOCUMENT_UNREADABLE", reason, options);
	}
}

const unreadable = (reason: string) => new DocumentUnreadableError(reason);

const SLICE_MS = 12;

/** Gives the window a turn whenever a slice of work is used up, and throws once the reader has closed. */
function paced(signal?: AbortSignal): () => Promise<void> {
	let end = performance.now() + SLICE_MS;
	return async () => {
		signal?.throwIfAborted();
		if (performance.now() < end) return;
		await new Promise((resolve) => setTimeout(resolve));
		signal?.throwIfAborted();
		end = performance.now() + SLICE_MS;
	};
}

/** Collects plain text up to a number of UTF-8 bytes, joining runs of blank lines. */
class TextSink {
	private readonly encoder = new TextEncoder();
	private readonly kept: Uint8Array;
	private length = 0;
	private highSurrogate = "";
	private newlines = 2;
	more = false;
	private inline = false;
	private started = false;
	private gap = false;
	constructor(limit: number) {
		this.kept = new Uint8Array(limit);
	}
	add(text: string) {
		if (!text || this.more) return;
		if (this.inline) {
			const words = text.replace(/\s+/g, " ");
			const body = words.trim();
			if (words.startsWith(" ")) this.gap = true;
			if (!body) return;
			this.push(this.gap && this.started ? ` ${body}` : body);
			this.started = true;
			this.gap = words.endsWith(" ");
		} else {
			this.push(text);
		}
		this.newlines = 0;
	}
	/** Keeps what `write` adds on one line, with single spaces between words. */
	oneLine(write: () => void) {
		const nested = this.inline;
		if (!nested || !this.gap) this.started = false;
		this.inline = true;
		write();
		this.inline = nested;
		this.gap = false;
	}
	private push(added: string) {
		const joined = this.highSurrogate + added;
		const split = /[\uD800-\uDBFF]$/.test(joined);
		this.highSurrogate = split ? joined.slice(-1) : "";
		const text = split ? joined.slice(0, -1) : joined;
		const { read, written } = this.encoder.encodeInto(text, this.kept.subarray(this.length));
		this.length += written;
		if (read < text.length) this.more = true;
	}
	/** Ends the line, leaving at most `blank` empty lines after it. */
	line(blank = 0) {
		if (this.inline) return this.hardLine();
		while (this.newlines <= blank && !this.more) {
			this.hardLine();
		}
	}
	/** Ends the line even when it is empty. */
	hardLine() {
		if (this.more) return;
		if (this.inline) {
			this.gap = true;
			return;
		}
		this.push("\n");
		this.newlines += 1;
	}
	get atLineStart() {
		return this.newlines > 0;
	}
	result(): DocumentText {
		return { text: new TextDecoder().decode(this.kept.subarray(0, this.length)).trimEnd(), more: this.more };
	}
}

/** Parsed only to be read: a parsed document has no page, so nothing in it runs or loads. */
function parseXml(xml: string): Document | undefined {
	if (/<!ENTITY/i.test(xml)) throw unreadable("Entity declarations are not read");
	const document = new DOMParser().parseFromString(xml, "application/xml");
	return document.getElementsByTagName("parsererror").length > 0 ? undefined : document;
}

const byName = (document: Document, name: string) => Array.from(document.getElementsByTagNameNS("*", name));

async function openArchive(bytes: Uint8Array, signal?: AbortSignal) {
	await checkOfficeZip(bytes, ZIP_LIMITS, signal);
	signal?.throwIfAborted();
	const { default: JSZip } = await loadChunk(() => import("jszip"));
	const zip = await JSZip.loadAsync(bytes);
	let room = ZIP_LIMITS.xml;
	const has = (path: string) => Object.hasOwn(zip.files, path);
	const read = async (path: string) => {
		signal?.throwIfAborted();
		const raw = await (has(path) ? zip.files[path] : undefined)?.async("uint8array");
		if (!raw) return undefined;
		room -= raw.byteLength;
		if (room < 0) throw new OfficeTooLargeError();
		const utf16 = raw[0] === 0xff && raw[1] === 0xfe ? "utf-16le" : raw[0] === 0xfe && raw[1] === 0xff ? "utf-16be" : undefined;
		return new TextDecoder(utf16 ?? "utf-8").decode(raw);
	};
	return { has, read };
}

const ODT_TEXT = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const ODT_SKIPPED = new Set(["annotation", "tracked-changes", "sequence-decls", "variable-decls", "user-field-decls", "forms", "note-citation", "object", "object-ole"]);
const ODT_FORM = "urn:oasis:names:tc:opendocument:xmlns:form:1.0";
const ODT_DRAW = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0";
const ODT_OFFICE = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const XML = "http://www.w3.org/XML/1998/namespace";
const MAX_SPACES = 256;

/** What each visible list box and combo box shows, by its id. As in Writer, one with only a default was cleared. */
function odtFormValues(content: Document): Map<string, string> {
	const values = new Map<string, string>();
	const controls = (name: string) => Array.from(content.getElementsByTagNameNS(ODT_FORM, name));
	const add = (control: Element, value: string) => {
		const id = control.getAttributeNS(XML, "id") ?? control.getAttributeNS(ODT_FORM, "id");
		const invisible = childrenNamed(control, "properties").flatMap((properties) => childrenNamed(properties, "property")).some((property) =>
			property.getAttributeNS(ODT_FORM, "property-name") === "EnableVisible" && property.getAttributeNS(ODT_OFFICE, "boolean-value") === "false");
		if (id && !invisible) values.set(id, value.replace(/\s+/g, " ").trim());
	};
	for (const list of controls("listbox")) {
		const selected = childrenNamed(list, "option").filter((option) => option.getAttributeNS(ODT_FORM, "current-selected") === "true");
		add(list, selected.map((option) => option.getAttributeNS(ODT_FORM, "label") ?? "").join(", "));
	}
	for (const combo of controls("combobox")) add(combo, combo.getAttributeNS(ODT_FORM, "current-value") ?? "");
	return values;
}

function writeOdt(node: Node, sink: TextSink, formValues: Map<string, string>) {
	for (const child of Array.from(node.childNodes)) {
		if (sink.more) return;
		if (child.nodeType === Node.TEXT_NODE) {
			const parent = child.parentElement;
			if (parent?.namespaceURI !== ODT_TEXT || parent.localName === "list" || parent.localName === "section") continue;
			sink.add((child.textContent ?? "").replace(/[\t\r\n ]+/g, " "));
			continue;
		}
		if (!(child instanceof Element) || ODT_SKIPPED.has(child.localName)) continue;
		switch (child.localName) {
			case "s":
				sink.add(" ".repeat(Math.min(MAX_SPACES, Math.max(1, Number(child.getAttributeNS(ODT_TEXT, "c")) || 1))));
				break;
			case "tab":
				sink.add("\t");
				break;
			case "line-break":
				sink.hardLine();
				break;
			case "control": {
				const value = formValues.get(child.getAttributeNS(ODT_DRAW, "control") ?? "");
				if (value) sink.add(child.getAttributeNS(ODT_TEXT, "anchor-type") === "as-char" ? value : `${value} `);
				break;
			}
			case "note":
				sink.add(" [");
				for (const body of childrenNamed(child, "note-body")) sink.oneLine(() => writeOdt(body, sink, formValues));
				sink.add("]");
				break;
			case "table-row":
				sink.line();
				for (const [index, cell] of childrenNamed(child, "table-cell").entries()) {
					if (sink.more) return;
					if (index > 0) sink.add("\t");
					sink.oneLine(() => writeOdt(cell, sink, formValues));
				}
				sink.hardLine();
				break;
			case "p":
			case "h":
				writeOdt(child, sink, formValues);
				sink.hardLine();
				break;
			default:
				writeOdt(child, sink, formValues);
		}
	}
}

const childrenNamed = (element: Element, name: string) => Array.from(element.children).filter((child) => child.localName === name);

async function readOdt(bytes: Uint8Array, sink: TextSink, signal?: AbortSignal) {
	const { read } = await openArchive(bytes, signal);
	if (/<(?:[\w.-]+:)?encryption-data\b/.test((await read("META-INF/manifest.xml")) ?? "")) throw unreadable("Password protected");
	const content = parseXml((await read("content.xml")) ?? "");
	const body = content && byName(content, "body")[0];
	if (!body) throw unreadable("No document text");
	signal?.throwIfAborted();
	writeOdt(body, sink, odtFormValues(content));
}

const HTML_SKIPPED = new Set(["script", "style", "head", "template", "noscript", "svg", "math", "iframe", "object", "rt", "rp"]);
const HTML_BLOCKS = new Set(["address", "article", "aside", "blockquote", "body", "dd", "div", "dl", "dt", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table", "tr", "ul"]);
const SPACED_BLOCKS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "pre", "blockquote", "table"]);

/** Stops at every element, so the caller can spread the work out. */
function* writeHtml(node: Node, sink: TextSink, pre = false): Generator<undefined, void> {
	for (const child of Array.from(node.childNodes)) {
		if (sink.more) return;
		if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
			const text = child.textContent ?? "";
			const collapsed = pre ? text : text.replace(/[\t\r\n\f ]+/g, " ");
			sink.add(!pre && sink.atLineStart ? collapsed.trimStart() : collapsed);
			continue;
		}
		if (!(child instanceof Element)) continue;
		yield;
		const name = child.localName.toLowerCase();
		if (HTML_SKIPPED.has(name)) continue;
		if (name === "br") {
			sink.hardLine();
			continue;
		}
		const block = HTML_BLOCKS.has(name);
		const blank = SPACED_BLOCKS.has(name) ? 1 : 0;
		if (block) sink.line(blank);
		if (name === "li") sink.add("• ");
		yield* writeHtml(child, sink, pre || name === "pre");
		if (name === "td" || name === "th") sink.add("\t");
		if (block) sink.line(blank);
	}
}

/** The archive path `href` names, read from the folder of `from`: decoded, or as written when only that is in the archive. */
function resolvePath(from: string, href: string, has: (path: string) => boolean): string | undefined {
	const resolve = (reference: string) => {
		try {
			const url = new URL(reference, `http://book/${from.split("/").map(encodeURIComponent).join("/")}`);
			return url.host === "book" ? decodeURIComponent(url.pathname.replace(/^\/+/, "")) : undefined;
		} catch {
			return undefined;
		}
	};
	const decoded = resolve(href);
	if (decoded !== undefined && has(decoded)) return decoded;
	const literal = resolve(href.replaceAll("%", "%25"));
	return literal !== undefined && has(literal) ? literal : decoded;
}

const HTML_STEPS = 256;

async function readEpub(bytes: Uint8Array, sink: TextSink, signal?: AbortSignal) {
	const { has, read } = await openArchive(bytes, signal);
	const container = parseXml((await read("META-INF/container.xml")) ?? "");
	const packagePath = container && byName(container, "rootfile")[0]?.getAttribute("full-path");
	const book = packagePath ? parseXml((await read(packagePath)) ?? "") : undefined;
	if (!packagePath || !book) throw unreadable("Not an EPUB");
	const encryption = await read("META-INF/encryption.xml");
	const encryptionDocument = encryption === undefined ? undefined : parseXml(encryption);
	if (encryption !== undefined && !encryptionDocument) throw unreadable("Protected");
	const encrypted = new Set((encryptionDocument ? byName(encryptionDocument, "CipherReference") : []).map((entry) => resolvePath("", entry.getAttribute("URI") ?? "", has)));
	const items = new Map(byName(book, "item").map((item) => [item.getAttribute("id"), item.getAttribute("href")]));
	const pace = paced(signal);
	const seen = new Set<string>();
	let chapters = 0;
	for (const entry of byName(book, "itemref")) {
		if (sink.more) return;
		const href = items.get(entry.getAttribute("idref"));
		const path = href ? resolvePath(packagePath, href, has) : undefined;
		if (!path || seen.has(path)) continue;
		seen.add(path);
		await pace();
		if (encrypted.has(path)) throw unreadable("Protected");
		const source = await read(path);
		if (source === undefined) continue;
		const chapter = parseXml(source) ?? new DOMParser().parseFromString(source, "text/html");
		const body = byName(chapter, "body")[0];
		if (!body) continue;
		chapters += 1;
		sink.line(1);
		const walk = writeHtml(body, sink);
		for (let step = 0; !walk.next().done; step += 1) {
			if (step % HTML_STEPS === 0) await pace();
		}
	}
	if (chapters === 0) throw unreadable("No chapters");
}

const RTF_SKIPPED = new Set(["fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "header", "headerl", "headerr", "headerf", "footer", "footerl", "footerr", "footerf", "themedata", "datastore", "xmlnstbl", "listtable", "listoverridetable", "revtbl", "rsidtbl", "generator", "fldinst", "bkmkstart", "bkmkend", "annotation", "atnid", "atnauthor", "tc", "xe", "nonshppict", "sp"]);
const RTF_SYMBOLS: Record<string, string> = { tab: "\t", pmartabql: "\t", pmartabqc: "\t", pmartabqr: "\t", pindtabql: "\t", pindtabqc: "\t", pindtabqr: "\t", emdash: "—", endash: "–", bullet: "•", lquote: "‘", rquote: "’", ldblquote: "“", rdblquote: "”", emspace: "\u2003", enspace: "\u2002", cell: "\t", nestcell: "\t" };
const RTF_CHUNK_BYTES = 64 * 1024;
const MAX_RTF_DEPTH = 10_000;
const RTF_LINES = new Set(["par", "line", "row", "nestrow", "sect", "page"]);
/** Windows character sets, by the number a font gives, as the code pages text is in. */
const RTF_CHARSETS: Record<number, number> = { 128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250 };
const CODE_PAGES: Record<number, string> = { 932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5", 10000: "macintosh", 65001: "utf-8" };

function codePageDecoder(page: number): TextDecoder {
	try {
		return new TextDecoder(CODE_PAGES[page] ?? `windows-${page}`);
	} catch {
		return new TextDecoder("windows-1252");
	}
}

type RtfGroup = { skip: boolean; hidden: boolean; deleted: boolean; fonts: boolean; unicodeSkip: number; font: number };

async function readRtf(bytes: Uint8Array, sink: TextSink, signal?: AbortSignal) {
	const at = (index: number) => bytes[index] ?? 0;
	const start = at(0) === 0xef && at(1) === 0xbb && at(2) === 0xbf ? 3 : 0;
	if (String.fromCharCode(...bytes.subarray(start, start + 5)) !== "{\\rtf") throw unreadable("Not an RTF file");
	const letter = (code: number) => (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a);
	const digit = (code: number) => code >= 0x30 && code <= 0x39;
	const fontPages = new Map<number, number>();
	const decoders = new Map<number, TextDecoder>();
	const stack: RtfGroup[] = [];
	let group: RtfGroup = { skip: false, hidden: false, deleted: false, fonts: false, unicodeSkip: 1, font: -1 };
	let page = 1252;
	let pending: number[] = [];
	let toSkip = 0;
	const silent = () => group.skip || group.hidden || group.deleted;
	let streaming: TextDecoder | undefined;
	const flush = (stream = false) => {
		if (pending.length === 0 && !streaming) return;
		const code = fontPages.get(group.font) ?? page;
		let decoder = streaming ?? decoders.get(code);
		if (!decoder) decoders.set(code, decoder = codePageDecoder(code));
		sink.add(decoder.decode(Uint8Array.from(pending), { stream }));
		streaming = stream ? decoder : undefined;
		pending = [];
	};
	const byte = (value: number) => {
		if (toSkip > 0) toSkip -= 1;
		else if (!silent()) {
			pending.push(value);
			if (pending.length >= RTF_CHUNK_BYTES) flush(true);
		}
	};
	const text = (value: string) => {
		if (toSkip > 0) {
			toSkip -= 1;
			return;
		}
		flush();
		if (!silent()) sink.add(value);
	};
	let index = start;
	const pace = paced(signal);
	let paceAt = start;
	while (index < bytes.length && !sink.more) {
		if (index >= paceAt) {
			await pace();
			paceAt = index + RTF_CHUNK_BYTES;
		}
		const code = at(index);
		if (code === 0x7b) {
			flush();
			toSkip = 0;
			if (stack.length >= MAX_RTF_DEPTH) throw unreadable("Too many nested groups");
			stack.push(group);
			group = { ...group };
			index += 1;
		} else if (code === 0x7d) {
			flush();
			toSkip = 0;
			const outer = stack.pop();
			if (!outer) throw unreadable("Unbalanced groups");
			group = outer;
			index += 1;
			if (stack.length === 0) return;
		} else if (code === 0x0d || code === 0x0a || code === 0) {
			index += 1;
		} else if (code !== 0x5c) {
			byte(code);
			index += 1;
		} else if (!letter(at(index + 1))) {
			const symbol = String.fromCharCode(at(index + 1));
			index += 2;
			if (symbol === "'") {
				const value = Number.parseInt(String.fromCharCode(at(index), at(index + 1)), 16);
				if (!Number.isNaN(value)) byte(value);
				index += 2;
			} else if (symbol === "*") {
				group.skip = true;
			} else if (symbol === "\\" || symbol === "{" || symbol === "}") {
				byte(symbol.charCodeAt(0));
			} else if (symbol === "~") {
				text("\u00a0");
			} else if (symbol === "_") {
				text("\u2011");
			} else if (symbol === "\n" || symbol === "\r") {
				flush();
				if (!silent()) sink.hardLine();
			}
		} else {
			let end = index + 1;
			while (letter(at(end)) && end - index < 33) end += 1;
			const word = String.fromCharCode(...bytes.subarray(index + 1, end));
			const numberAt = end;
			if (at(end) === 0x2d) end += 1;
			while (digit(at(end)) && end - numberAt < 12) end += 1;
			const value = end > numberAt ? Number(String.fromCharCode(...bytes.subarray(numberAt, end))) : undefined;
			index = at(end) === 0x20 ? end + 1 : end;
			if (word === "bin") {
				index += Math.max(0, value || 0);
			} else if (word === "u") {
				text(String.fromCharCode((value ?? 0) & 0xffff));
				toSkip = group.unicodeSkip;
			} else if (word === "uc") {
				group.unicodeSkip = Math.min(16, Math.max(0, value ?? 1));
			} else if (word === "fonttbl") {
				group.skip = true;
				group.fonts = true;
			} else if (RTF_SKIPPED.has(word)) {
				group.skip = true;
			} else if (word === "ansicpg") {
				page = value || page;
			} else if (word === "mac") {
				page = 10000;
			} else if (word === "f") {
				flush();
				group.font = value ?? 0;
			} else if (word === "plain") {
				flush();
				group.hidden = false;
				group.deleted = false;
				group.font = -1;
			} else if (word === "fcharset") {
				const fontPage = RTF_CHARSETS[value ?? 0];
				if (group.fonts && fontPage) fontPages.set(group.font, fontPage);
			} else if (word === "v" || word === "deleted") {
				flush();
				group[word === "v" ? "hidden" : "deleted"] = value !== 0;
			} else if (Object.hasOwn(RTF_SYMBOLS, word)) {
				text(RTF_SYMBOLS[word]);
			} else if (RTF_LINES.has(word)) {
				flush();
				if (!silent()) sink.hardLine();
			}
		}
	}
	if (!sink.more) throw unreadable("The file is cut short");
}

export async function fetchDocumentText(url: string, kind: TextDocumentKind, limit: number, signal: AbortSignal): Promise<DocumentText> {
	const response = await fetch(url, { signal });
	if (!response.ok) throw new AoError("ATTACHMENT_TEXT_READ_FAILED", `Read failed: ${response.status}`);
	const { bytes, truncated } = await readBoundedResponseBytes(response, MAX_OFFICE_BYTES);
	if (truncated) throw new OfficeTooLargeError();
	return readDocumentText(bytes, kind, limit, signal).catch((error: unknown) => {
		if (error instanceof OfficeTooLargeError || error instanceof OfficeChunkError) throw error;
		throw new DocumentUnreadableError("The document could not be read", { cause: error });
	});
}

/** The words of a document, without its formatting, up to `limit` bytes of UTF-8. */
export async function readDocumentText(bytes: Uint8Array, kind: TextDocumentKind, limit: number, signal?: AbortSignal): Promise<DocumentText> {
	const sink = new TextSink(limit);
	if (kind === "odt") await readOdt(bytes, sink, signal);
	else if (kind === "epub") await readEpub(bytes, sink, signal);
	else await readRtf(bytes, sink, signal);
	return sink.result();
}

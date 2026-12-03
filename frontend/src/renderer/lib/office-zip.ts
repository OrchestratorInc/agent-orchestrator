/**
 * Refuses an Office file that would unpack to far more than it weighs before
 * any parser unpacks it: a 0.4 MB file can hold a 400 MB part.
 */

import type { OfficeKind } from "./office-files";

export type OfficeZipLimits = {
	entries: number;
	/** Everything in the archive. */
	total: number;
	/** The parts parsers hold as text and trees, which cost many times their size. */
	xml: number;
};

const MiB = 1024 * 1024;

/**
 * Word's text limit is far lower: its pages are built whole, on the main
 * thread, at about 0.4 s and 150 MB per MiB of text. Excel is read in a
 * worker, and a presentation draws slides as they are reached
 * (lib/pptx-limits).
 */
export const OFFICE_ZIP_LIMITS: Record<OfficeKind, OfficeZipLimits> = {
	docx: { entries: 10_000, total: 200 * MiB, xml: 8 * MiB },
	pptx: { entries: 10_000, total: 200 * MiB, xml: 64 * MiB },
	xlsx: { entries: 10_000, total: 200 * MiB, xml: 64 * MiB },
};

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
		const encrypted = (view.getUint16(at + 8, true) & 1) !== 0;
		const method = view.getUint16(at + 10, true);
		if (encrypted || (method !== 0 && method !== 8)) throw new OfficeZipError("Unsupported zip entry");
		entries.push({
			compressed: view.getUint32(at + 20, true),
			method,
			name: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)),
			offset: view.getUint32(at + 42, true),
			size: view.getUint32(at + 24, true),
		});
		at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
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
 * them whatever they hold. Undefined until a byte that is not white space or
 * a byte order mark.
 */
function beginsLikeXml(bytes: Uint8Array): boolean | undefined {
	const first = bytes.find((byte) => byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0xef && byte !== 0xbb && byte !== 0xbf);
	return first === undefined ? undefined : first === 0x3c;
}

/**
 * Unpacks one entry, keeping nothing, and throws when it holds more than its
 * directory entry says, or more XML than there is room for. Returns its XML bytes.
 */
async function verifyEntry(bytes: Uint8Array, entry: Entry, xmlRoom: number): Promise<number> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (entry.offset + 30 > bytes.byteLength || view.getUint32(entry.offset, true) !== LOCAL_ENTRY) throw new OfficeZipError("Corrupted zip entry");
	const localNameLength = view.getUint16(entry.offset + 26, true);
	const start = entry.offset + 30 + localNameLength + view.getUint16(entry.offset + 28, true);
	if (start + entry.compressed > bytes.byteLength) throw new OfficeZipError("Corrupted zip entry");
	const localName = new TextDecoder().decode(bytes.subarray(entry.offset + 30, entry.offset + 30 + localNameLength));
	const packed = bytes.subarray(start, start + entry.compressed);
	let total = 0;
	let xml = (TEXT_NAME.test(entry.name) || TEXT_NAME.test(localName) ? true : undefined) as boolean | undefined;
	const take = (chunk: Uint8Array) => {
		total += chunk.byteLength;
		xml ??= beginsLikeXml(chunk);
		if (total > entry.size || (xml !== false && total > xmlRoom)) throw new OfficeTooLargeError();
	};
	if (entry.method === 0) {
		if (entry.size !== entry.compressed) throw new OfficeZipError("Corrupted zip entry");
		take(packed);
		return xml === false ? 0 : total;
	}
	const stream = new DecompressionStream("deflate-raw");
	const writer = stream.writable.getWriter();
	const written = writer.write(packed.slice()).then(() => writer.close());
	// A failure also rejects the read below, which is the one reported.
	written.catch(() => undefined);
	const reader = stream.readable.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return xml === false ? 0 : total;
		try {
			take(value);
		} catch (error) {
			void reader.cancel().catch(() => undefined);
			throw error;
		}
	}
}

/**
 * Throws OfficeTooLargeError for an archive over the limits, and another
 * error for one that cannot be read. The declared sizes are checked first,
 * then each entry is unpacked once to see that it keeps to its size and how
 * much of it is XML.
 */
export async function checkOfficeZip(bytes: Uint8Array, limits: OfficeZipLimits): Promise<void> {
	const entries = readDirectory(bytes);
	if (entries.length > limits.entries) throw new OfficeTooLargeError();
	if (entries.reduce((total, entry) => total + entry.size, 0) > limits.total) throw new OfficeTooLargeError();
	let xml = 0;
	for (const entry of entries) xml += await verifyEntry(bytes, entry, limits.xml - xml);
}

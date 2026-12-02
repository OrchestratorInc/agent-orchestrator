/**
 * Refuses an Office file that would unpack to far more than it weighs before
 * any parser unpacks it: a 0.4 MB file can hold a 400 MB part.
 */

export type OfficeZipLimits = {
	entries: number;
	/** Everything in the archive. */
	total: number;
	/** The parts parsers hold as text and trees, which cost many times their size. */
	xml: number;
};

export const OFFICE_ZIP_LIMITS: OfficeZipLimits = { entries: 10_000, total: 200 * 1024 * 1024, xml: 64 * 1024 * 1024 };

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

type Entry = { compressed: number; method: number; offset: number; size: number; xml: boolean };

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
		const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
		const encrypted = (view.getUint16(at + 8, true) & 1) !== 0;
		const method = view.getUint16(at + 10, true);
		if (encrypted || (method !== 0 && method !== 8)) throw new OfficeZipError("Unsupported zip entry");
		entries.push({
			compressed: view.getUint32(at + 20, true),
			method,
			offset: view.getUint32(at + 42, true),
			size: view.getUint32(at + 24, true),
			xml: !/(^|\/)(media|embeddings|fonts)\//i.test(name),
		});
		at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
	}
	// Entries past the count would be read by a parser that walks the whole directory.
	if (at !== end) throw new OfficeZipError("Corrupted zip directory");
	return entries;
}

/** Unpacks one entry, keeping nothing, and throws when it holds more than its directory entry says. */
async function verifyEntry(bytes: Uint8Array, entry: Entry): Promise<void> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (entry.offset + 30 > bytes.byteLength || view.getUint32(entry.offset, true) !== LOCAL_ENTRY) throw new OfficeZipError("Corrupted zip entry");
	const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
	if (start + entry.compressed > bytes.byteLength) throw new OfficeZipError("Corrupted zip entry");
	if (entry.method === 0) {
		if (entry.size !== entry.compressed) throw new OfficeZipError("Corrupted zip entry");
		return;
	}
	const stream = new DecompressionStream("deflate-raw");
	const writer = stream.writable.getWriter();
	const written = writer.write(bytes.slice(start, start + entry.compressed)).then(() => writer.close());
	// A failure also rejects the read below, which is the one reported.
	written.catch(() => undefined);
	const reader = stream.readable.getReader();
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > entry.size) {
			void reader.cancel().catch(() => undefined);
			throw new OfficeTooLargeError();
		}
	}
}

/**
 * Throws OfficeTooLargeError for an archive over the limits, and another
 * error for one that cannot be read. The declared sizes are checked first,
 * then each entry is unpacked once to see that it keeps to its size.
 */
export async function checkOfficeZip(bytes: Uint8Array, limits: OfficeZipLimits = OFFICE_ZIP_LIMITS): Promise<void> {
	const entries = readDirectory(bytes);
	if (entries.length > limits.entries) throw new OfficeTooLargeError();
	let total = 0;
	let xml = 0;
	for (const entry of entries) {
		total += entry.size;
		if (entry.xml) xml += entry.size;
	}
	if (total > limits.total || xml > limits.xml) throw new OfficeTooLargeError();
	for (const entry of entries) await verifyEntry(bytes, entry);
}

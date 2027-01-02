import type { CookiesSetDetails } from "electron";
import { AoError } from "../../../packages/shared/telemetry/ao-error";

export type CookiePartitionKey = { topLevelSite: string; hasCrossSiteAncestor: boolean };

export type SigninCookie = CookiesSetDetails & { partitionKey?: CookiePartitionKey };

export type LocalStorageItem = { key: string; value: string };
export type LocalStorageOrigin = { origin: string; items: LocalStorageItem[] };

export const LOCAL_STORAGE_MAX_ORIGIN_BYTES = 5 * 1024 * 1024;

const LEVELDB_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;

export class SnappyError extends Error {}

class DecompressionBudget {
	constructor(private left: number) {}

	decompress(raw: Buffer): Buffer {
		const block = snappyDecompress(raw);
		this.left -= block.length;
		if (this.left < 0) throw new AoError("BROWSER_SITE_DATA_TOO_LARGE", "The browser's site data is too large to read.");
		return block;
	}
}

export function snappyDecompress(input: Buffer, maxBytes = 64 * 1024 * 1024): Buffer {
	let pos = 0;
	let length = 0;
	for (let shift = 0; ; shift += 7) {
		if (pos >= input.length || shift > 28) throw new SnappyError("Snappy length is invalid.");
		const byte = input[pos++]!;
		length += (byte & 0x7f) * 2 ** shift;
		if (byte < 0x80) break;
	}
	if (length > maxBytes) throw new SnappyError("Snappy block is too large.");
	const output = Buffer.alloc(length);
	let out = 0;
	while (pos < input.length) {
		const tag = input[pos++]!;
		const kind = tag & 3;
		if (kind === 0) {
			let size = tag >> 2;
			if (size >= 60) {
				const bytes = size - 59;
				if (pos + bytes > input.length) throw new SnappyError("Snappy literal is truncated.");
				size = input.readUIntLE(pos, bytes);
				pos += bytes;
			}
			size += 1;
			if (pos + size > input.length || out + size > length) throw new SnappyError("Snappy literal is truncated.");
			input.copy(output, out, pos, pos + size);
			pos += size;
			out += size;
			continue;
		}
		let size: number;
		let offset: number;
		if (kind === 1) {
			if (pos >= input.length) throw new SnappyError("Snappy copy is truncated.");
			size = 4 + ((tag >> 2) & 7);
			offset = ((tag >> 5) << 8) | input[pos++]!;
		} else if (kind === 2) {
			if (pos + 2 > input.length) throw new SnappyError("Snappy copy is truncated.");
			size = (tag >> 2) + 1;
			offset = input.readUInt16LE(pos);
			pos += 2;
		} else {
			if (pos + 4 > input.length) throw new SnappyError("Snappy copy is truncated.");
			size = (tag >> 2) + 1;
			offset = input.readUInt32LE(pos);
			pos += 4;
		}
		if (offset === 0 || offset > out || out + size > length) throw new SnappyError("Snappy copy is out of range.");
		for (let index = 0; index < size; index += 1) output[out + index] = output[out - offset + index]!;
		out += size;
	}
	if (out !== length) throw new SnappyError("Snappy block is truncated.");
	return output;
}

type LevelEntry = { sequence: number; deleted: boolean; value: Buffer };

export type LevelDBFile = { name: string; bytes: Buffer };

export type LevelDBRead = { entries: Map<string, Buffer>; unreadable: number };

function readVarint(buffer: Buffer, start: number): [number, number] {
	let value = 0;
	let pos = start;
	for (let shift = 0; shift <= 63; shift += 7) {
		if (pos >= buffer.length) throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB varint is truncated.");
		const byte = buffer[pos++]!;
		value += (byte & 0x7f) * 2 ** shift;
		if (byte < 0x80) return [value, pos];
	}
	throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB varint is invalid.");
}

const CRC32C_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let index = 0; index < 256; index += 1) {
		let crc = index;
		for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
		table[index] = crc >>> 0;
	}
	return table;
})();

function crc32c(bytes: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of bytes) crc = CRC32C_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

function unmaskCrc(masked: number): number {
	const rotated = (masked - 0xa282ead8) >>> 0;
	return ((rotated >>> 17) | (rotated << 15)) >>> 0;
}

function remember(entries: Map<string, LevelEntry>, key: Buffer, entry: LevelEntry): void {
	const id = key.toString("latin1");
	const current = entries.get(id);
	if (!current || current.sequence <= entry.sequence) entries.set(id, entry);
}

function readLogRecords(bytes: Buffer): { records: Buffer[]; corrupt: boolean } {
	const BLOCK = 32 * 1024;
	const records: Buffer[] = [];
	let corrupt = false;
	let pending: Buffer[] | null = null;
	let pos = 0;
	while (pos + 7 <= bytes.length) {
		const left = BLOCK - (pos % BLOCK);
		if (left < 7) {
			pos += left;
			continue;
		}
		const length = bytes.readUInt16LE(pos + 4);
		const type = bytes[pos + 6]!;
		if (type === 0 && length === 0) {
			pos += left;
			continue;
		}
		const end = pos + 7 + length;
		if (end > bytes.length) break;
		if (length > left - 7) {
			corrupt = true;
			break;
		}
		const payload = bytes.subarray(pos + 7, end);
		const valid = unmaskCrc(bytes.readUInt32LE(pos)) === crc32c(bytes.subarray(pos + 6, end));
		pos = end;
		if (!valid) {
			corrupt = true;
			pending = null;
			continue;
		}
		if (type === 1) {
			records.push(payload);
			pending = null;
		} else if (type === 2) {
			pending = [payload];
		} else if (type === 3 && pending) {
			pending.push(payload);
		} else if (type === 4 && pending) {
			pending.push(payload);
			records.push(Buffer.concat(pending));
			pending = null;
		} else {
			corrupt = true;
			pending = null;
		}
	}
	return { records, corrupt };
}

function readWriteBatch(batch: Buffer, entries: Map<string, LevelEntry>): void {
	if (batch.length < 12) throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB batch is truncated.");
	const base = batch.readUInt32LE(0) + batch.readUInt32LE(4) * 2 ** 32;
	const count = batch.readUInt32LE(8);
	let pos = 12;
	for (let index = 0; index < count; index += 1) {
		const kind = batch[pos++];
		let keyLength: number;
		[keyLength, pos] = readVarint(batch, pos);
		const key = batch.subarray(pos, pos + keyLength);
		pos += keyLength;
		if (key.length !== keyLength) throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB batch is truncated.");
		if (kind === 1) {
			let valueLength: number;
			[valueLength, pos] = readVarint(batch, pos);
			const value = batch.subarray(pos, pos + valueLength);
			pos += valueLength;
			if (value.length !== valueLength) throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB batch is truncated.");
			remember(entries, key, { sequence: base + index, deleted: false, value });
		} else if (kind === 0) {
			remember(entries, key, { sequence: base + index, deleted: true, value: Buffer.alloc(0) });
		} else {
			throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB batch holds an unknown record.");
		}
	}
}

function readBlock(table: Buffer, handle: { offset: number; size: number }, budget: DecompressionBudget): Buffer {
	const end = handle.offset + handle.size;
	if (end + 5 > table.length) throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB block is out of range.");
	const raw = table.subarray(handle.offset, end);
	const compression = table[end];
	if (compression === 0) return raw;
	if (compression === 1) return budget.decompress(raw);
	throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB block uses an unsupported compression.");
}

function* blockEntries(block: Buffer): Generator<[Buffer, Buffer]> {
	if (block.length < 4) throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB block is truncated.");
	const restarts = block.readUInt32LE(block.length - 4);
	const limit = block.length - 4 - restarts * 4;
	if (limit < 0) throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB block is invalid.");
	let pos = 0;
	let previous = Buffer.alloc(0);
	while (pos < limit) {
		let shared: number;
		let unshared: number;
		let valueLength: number;
		[shared, pos] = readVarint(block, pos);
		[unshared, pos] = readVarint(block, pos);
		[valueLength, pos] = readVarint(block, pos);
		if (shared > previous.length || pos + unshared + valueLength > limit) throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB block entry is invalid.");
		const key = Buffer.concat([previous.subarray(0, shared), block.subarray(pos, pos + unshared)]);
		pos += unshared;
		const value = block.subarray(pos, pos + valueLength);
		pos += valueLength;
		previous = key;
		yield [key, value];
	}
}

function readHandle(buffer: Buffer, start: number): [{ offset: number; size: number }, number] {
	const [offset, next] = readVarint(buffer, start);
	const [size, after] = readVarint(buffer, next);
	return [{ offset, size }, after];
}

function readTable(table: Buffer, entries: Map<string, LevelEntry>, budget: DecompressionBudget): void {
	if (table.length < 48 || table.readUInt32LE(table.length - 8) !== 0x8b80fb57 || table.readUInt32LE(table.length - 4) !== 0xdb477524) {
		throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB table footer is invalid.");
	}
	const footer = table.subarray(table.length - 48);
	const [, afterMeta] = readHandle(footer, 0);
	const [indexHandle] = readHandle(footer, afterMeta);
	for (const [, handleBytes] of blockEntries(readBlock(table, indexHandle, budget))) {
		const [handle] = readHandle(handleBytes, 0);
		for (const [internalKey, value] of blockEntries(readBlock(table, handle, budget))) {
			if (internalKey.length < 8) continue;
			const low = internalKey.readUInt32LE(internalKey.length - 8);
			const high = internalKey.readUInt32LE(internalKey.length - 4);
			const kind = low & 0xff;
			if (kind > 1) continue;
			remember(entries, internalKey.subarray(0, internalKey.length - 8), {
				sequence: high * 2 ** 24 + (low >>> 8),
				deleted: kind === 0,
				value,
			});
		}
	}
}

export function readLevelDB(files: LevelDBFile[], maxDecompressedBytes = LEVELDB_MAX_DECOMPRESSED_BYTES): LevelDBRead {
	const budget = new DecompressionBudget(maxDecompressedBytes);
	const entries = new Map<string, LevelEntry>();
	let unreadable = 0;
	for (const file of files) {
		try {
			if (file.name.endsWith(".log")) {
				const log = readLogRecords(file.bytes);
				for (const record of log.records) readWriteBatch(record, entries);
				if (log.corrupt) unreadable += 1;
			} else if (file.name.endsWith(".ldb") || file.name.endsWith(".sst")) {
				readTable(file.bytes, entries, budget);
			}
		} catch (error) {
			if (error instanceof AoError && error.code === "BROWSER_SITE_DATA_TOO_LARGE") throw error;
			unreadable += 1;
		}
	}
	const live = new Map<string, Buffer>();
	for (const [key, entry] of entries) if (!entry.deleted) live.set(key, entry.value);
	return { entries: live, unreadable };
}

// The files of a LevelDB's live version, from its MANIFEST: a table that a
// compaction replaced may still be on disk, and read with the rest it would
// bring back a value deleted since. null when the MANIFEST cannot be read
// whole; then every table is read, as before.
export function liveLevelDBFiles(manifest: Buffer): { tables: Set<number>; minLog: number } | null {
	const log = readLogRecords(manifest);
	if (log.corrupt || log.records.length === 0) return null;
	const tables = new Set<number>();
	let logNumber = 0;
	let prevLogNumber = 0;
	try {
		for (const edit of log.records) {
			let pos = 0;
			const varint = (): number => {
				const [value, next] = readVarint(edit, pos);
				pos = next;
				return value;
			};
			const bytes = (): void => {
				const length = varint();
				if (pos + length > edit.length) throw new AoError("BROWSER_SITE_DATA_UNREADABLE", "LevelDB manifest is truncated.");
				pos += length;
			};
			while (pos < edit.length) {
				switch (varint()) {
					case 1: bytes(); break;
					case 2: logNumber = varint(); break;
					case 3: case 4: varint(); break;
					case 5: varint(); bytes(); break;
					case 6: varint(); tables.delete(varint()); break;
					case 7: varint(); tables.add(varint()); varint(); bytes(); bytes(); break;
					case 9: prevLogNumber = varint(); break;
					default: return null;
				}
			}
		}
	} catch {
		return null;
	}
	return { tables, minLog: prevLogNumber > 0 ? Math.min(logNumber, prevLogNumber) : logNumber };
}

function chromiumString(bytes: Buffer): string | null {
	if (bytes.length === 0) return null;
	if (bytes[0] === 1) return bytes.subarray(1).toString("latin1");
	if (bytes[0] === 0 && bytes.length % 2 === 1) return bytes.subarray(1).toString("utf16le");
	return null;
}

export function webOrigin(raw: string): string | null {
	const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
	if (!/^https?:\/\/[^/?#@^\s]+$/i.test(trimmed)) return null;
	try {
		const url = new URL(trimmed);
		return url.origin === trimmed.toLowerCase() ? url.origin : null;
	} catch {
		return null;
	}
}

export function storageBytes(items: LocalStorageItem[]): number {
	return items.reduce((total, item) => total + Buffer.byteLength(item.key, "utf8") + Buffer.byteLength(item.value, "utf8"), 0);
}

export function chromiumLocalStorage(entries: Map<string, Buffer>): LocalStorageRead {
	const origins = new Map<string, LocalStorageItem[]>();
	for (const [id, value] of entries) {
		if (!id.startsWith("_")) continue;
		const separator = id.indexOf("\0", 1);
		if (separator < 0) continue;
		const origin = webOrigin(id.slice(1, separator));
		if (!origin) continue;
		const key = chromiumString(Buffer.from(id.slice(separator + 1), "latin1"));
		const text = chromiumString(value);
		if (key === null || text === null) continue;
		const items = origins.get(origin) ?? [];
		items.push({ key, value: text });
		origins.set(origin, items);
	}
	return finishOrigins(origins);
}

export function firefoxStorageOrigin(directory: string): string | null {
	const match = /^(https?)\+\+\+([^+^]+)(?:\+(\d{1,5}))?$/.exec(directory);
	if (!match) return null;
	return webOrigin(`${match[1]}://${match[2]}${match[3] ? `:${match[3]}` : ""}`);
}

export function firefoxStorageValue(value: unknown, conversion: number | null, compression: number): string | null {
	if (typeof value === "string") return value;
	if (!Buffer.isBuffer(value)) return null;
	if (compression !== 0 && compression !== 1) return null;
	const bytes = compression === 1 ? snappyDecompress(value) : value;
	if (conversion === 1) return bytes.toString("utf8");
	if (conversion === 0) return bytes.length % 2 === 0 ? bytes.toString("utf16le") : null;
	return bytes.length % 2 === 0 && bytes.includes(0) ? bytes.toString("utf16le") : bytes.toString("utf8");
}

export type LocalStorageRead = { origins: LocalStorageOrigin[]; oversized: number };

export function finishOrigins(origins: Map<string, LocalStorageItem[]>): LocalStorageRead {
	const kept = [...origins].filter(([, items]) => items.length > 0);
	const fitting = kept.filter(([, items]) => storageBytes(items) <= LOCAL_STORAGE_MAX_ORIGIN_BYTES);
	return {
		origins: fitting
			.map(([origin, items]) => ({ origin, items: items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) }))
			.sort((a, b) => a.origin.localeCompare(b.origin)),
		oversized: kept.length - fitting.length,
	};
}

import { open } from "node:fs/promises";

/**
 * A video codec that some browsers don't play: HEVC (Safari; Chrome, Edge
 * and Firefox only where the computer decodes it in hardware) and ProRes
 * (Safari on a Mac). A shared page's video in one is still included, and
 * the share popover says it may not play everywhere.
 */
export type BrowserLimitedCodec = "hevc" | "prores";

/** The containers whose codec is read: MP4 and QuickTime, the playable videos that can hold either. */
const ISO_VIDEO = /\.(?:mp4|m4v|mov)$/i;
/** The largest movie box read; one past it is left unread, and its video not warned about. */
const MAX_MOVIE_BOX = 64 << 20;
const HEVC = new Set(["hvc1", "hev1", "dvh1", "dvhe"]);
const PRORES = new Set(["apch", "apcn", "apcs", "apco", "ap4h", "ap4x"]);
/** The boxes between a movie and its sample descriptions. */
const CONTAINERS = new Set(["trak", "mdia", "minf", "stbl"]);

/**
 * The codec some browsers can't play that the video at filePath, named name,
 * is in, or undefined: for any other codec, another kind of file, or one that
 * can't be read. Only the file's top-level box headers and its movie box are
 * read, never its media.
 */
export async function browserLimitedVideoCodec(filePath: string, name: string): Promise<BrowserLimitedCodec | undefined> {
	if (!ISO_VIDEO.test(name)) return undefined;
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(filePath, "r");
	} catch {
		return undefined;
	}
	try {
		const { size } = await handle.stat();
		const header = Buffer.alloc(16);
		let offset = 0;
		while (offset + 8 <= size) {
			const { bytesRead } = await handle.read(header, 0, 16, offset);
			const box = boxHeader(header.subarray(0, bytesRead), size - offset);
			if (!box) return undefined;
			if (box.type === "moov") {
				const length = box.size - box.headerSize;
				if (length > MAX_MOVIE_BOX) return undefined;
				const movie = Buffer.alloc(length);
				const read = await handle.read(movie, 0, length, offset + box.headerSize);
				return codecIn(movie.subarray(0, read.bytesRead));
			}
			offset += box.size;
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		await handle.close();
	}
}

/**
 * The first codec some browsers can't play that a track's sample
 * descriptions name, in the body of a movie box or of a box inside one.
 */
export function codecIn(body: Buffer): BrowserLimitedCodec | undefined {
	let at = 0;
	while (at + 8 <= body.length) {
		const box = boxHeader(body.subarray(at, at + 16), body.length - at);
		if (!box) return undefined;
		const inner = body.subarray(at + box.headerSize, at + box.size);
		if (CONTAINERS.has(box.type)) {
			const found = codecIn(inner);
			if (found) return found;
		} else if (box.type === "stsd") {
			const found = sampleDescriptionCodec(inner);
			if (found) return found;
		}
		at += box.size;
	}
	return undefined;
}

/** A sample description box's body: version and flags, an entry count, then each entry's size and format. */
function sampleDescriptionCodec(body: Buffer): BrowserLimitedCodec | undefined {
	if (body.length < 8) return undefined;
	const count = body.readUInt32BE(4);
	let at = 8;
	for (let entry = 0; entry < count && at + 8 <= body.length; entry++) {
		// An entry that doesn't fit in the box is a broken file, not a codec.
		const entrySize = body.readUInt32BE(at);
		if (entrySize < 8 || at + entrySize > body.length) return undefined;
		const format = body.toString("latin1", at + 4, at + 8);
		if (HEVC.has(format)) return "hevc";
		if (PRORES.has(format)) return "prores";
		at += entrySize;
	}
	return undefined;
}

/**
 * A box's type, size and header size, from its first bytes, with remaining
 * bytes left in what holds it; undefined for a box that doesn't fit there.
 */
export function boxHeader(bytes: Buffer, remaining: number): { type: string; size: number; headerSize: number } | undefined {
	if (bytes.length < 8) return undefined;
	let size = bytes.readUInt32BE(0);
	let headerSize = 8;
	if (size === 1) {
		if (bytes.length < 16) return undefined;
		size = Number(bytes.readBigUInt64BE(8));
		headerSize = 16;
	} else if (size === 0) {
		// To the end of what holds it.
		size = remaining;
	}
	if (size < headerSize || size > remaining) return undefined;
	return { type: bytes.toString("latin1", 4, 8), size, headerSize };
}

import { open, type FileHandle } from "node:fs/promises";
import { artifactVideoBands, type ArtifactVideoBands, type ArtifactVideoFacts } from "../shared/artifact-video";
import { boxHeader } from "./share-video-codec";

// Reads what publish telemetry says about a video, from its headers alone.
// The daemon reads the same for ao.artifacts.registered (backend/internal/mediadetect).

/** The largest index read; a video whose index is larger is unknown. */
const MAX_INDEX = 64 << 20;
const MAX_TOP_LEVEL = 4096;
/** Boxes or elements parsed per video, so a crafted file cannot stall the main process; hours of cues fit. */
const MAX_PARSED = 500_000;
let parsed = 0;

function countParsed(): void {
	if (++parsed > MAX_PARSED) throw new Error("The video index has too many entries.");
}

/** A frame held longer, as in a paused screen recording, counts as this many seconds between keyframes. */
const MAX_FRAME_SECONDS = 0.25;

/** The bands of the video at filePath, named name. It never throws: what can't be read is unknown. */
export async function publishedVideoBands(filePath: string, name: string, size: number): Promise<ArtifactVideoBands> {
	let handle: FileHandle | undefined;
	try {
		handle = await open(filePath, "r");
		const magic = await readAt(handle, 0, 4);
		const facts = magic.length === 4 && magic.readUInt32BE(0) === EBML_HEADER ? await webmFacts(handle, size) : await mp4Facts(handle, size);
		return artifactVideoBands(name, size, facts);
	} catch {
		return artifactVideoBands(name, size);
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function readAt(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
	const buffer = Buffer.alloc(length);
	const { bytesRead } = await handle.read(buffer, 0, length, offset);
	return buffer.subarray(0, bytesRead);
}

async function mp4Facts(handle: FileHandle, size: number): Promise<ArtifactVideoFacts> {
	let offset = 0;
	let framesFirst = false;
	for (let visits = 0; offset + 8 <= size && visits < MAX_TOP_LEVEL; visits++) {
		const box = boxHeader(await readAt(handle, offset, 16), size - offset);
		if (!box) return {};
		if (box.type === "moov") {
			if (box.size > MAX_INDEX) return {};
			const movie = await readAt(handle, offset + box.headerSize, box.size - box.headerSize);
			parsed = 0;
			return movieFacts(movie, framesFirst);
		}
		framesFirst ||= box.type === "mdat";
		offset += box.size;
	}
	return {};
}

interface Box {
	type: string;
	body: Buffer;
}

function boxes(body: Buffer): Box[] {
	const found: Box[] = [];
	for (let at = 0; at + 8 <= body.length; ) {
		const box = boxHeader(body.subarray(at, at + 16), body.length - at);
		if (!box) break;
		countParsed();
		found.push({ type: box.type, body: body.subarray(at + box.headerSize, at + box.size) });
		at += box.size;
	}
	return found;
}

function boxAt(body: Buffer | undefined, ...types: string[]): Buffer | undefined {
	return types.reduce<Buffer | undefined>((inside, type) => inside && boxes(inside).find((box) => box.type === type)?.body, body);
}

function movieFacts(movie: Buffer, framesFirst: boolean): ArtifactVideoFacts {
	const video = boxes(movie).find((box) => box.type === "trak" && boxAt(box.body, "mdia", "hdlr")?.toString("latin1", 8, 12) === "vide")?.body;
	const header = boxAt(video, "tkhd");
	if (!video || !header) return {};
	const sizeAt = header[0] === 1 ? 88 : 76;
	const longerSide = Math.max(header.readUInt32BE(sizeAt), header.readUInt32BE(sizeAt + 4)) >>> 16;
	const samples = boxAt(video, "mdia", "minf", "stbl");
	const descriptions = boxAt(samples, "stsd");
	const entry = descriptions && boxes(descriptions.subarray(8))[0];
	const facts: ArtifactVideoFacts = { longerSide, codec: entry?.type, range: entry && videoRange(entry), index: framesFirst ? "end" : "start" };
	// A fragmented file's header knows only what came before its first fragment.
	if (boxAt(movie, "mvex")) return { ...facts, index: "none" };
	const track = headerTimes(boxAt(video, "mdia", "mdhd"));
	const whole = headerTimes(boxAt(movie, "mvhd"));
	const timed = whole.duration > 0 && whole.timescale > 0 ? whole : track;
	return {
		...facts,
		seconds: timed.timescale > 0 ? timed.duration / timed.timescale : 0,
		keyframeGap: samples && track.timescale > 0 ? keyframeGap(samples, track.timescale * MAX_FRAME_SECONDS) / track.timescale : 0,
	};
}

function headerTimes(body: Buffer | undefined): { timescale: number; duration: number } {
	if (!body || body.length < 20) return { timescale: 0, duration: 0 };
	if (body[0] !== 1) {
		const duration = body.readUInt32BE(16);
		return { timescale: body.readUInt32BE(12), duration: duration === 0xffffffff ? 0 : duration };
	}
	const duration = body.readBigUInt64BE(24);
	return { timescale: body.readUInt32BE(20), duration: duration === 0xffffffffffffffffn ? 0 : Number(duration) };
}

function videoRange(entry: Box): "hdr" | "sdr" | undefined {
	if (entry.type === "dvh1" || entry.type === "dvhe") return "hdr";
	// A video entry has 78 bytes of fixed fields before its own boxes.
	const colour = boxAt(entry.body.subarray(78), "colr");
	if (!colour || colour.length < 8 || !["nclx", "nclc"].includes(colour.toString("latin1", 0, 4))) return undefined;
	const transfer = colour.readUInt16BE(6);
	if (transfer === 0 || transfer === 2) return undefined;
	// PQ and HLG.
	return transfer === 16 || transfer === 18 ? "hdr" : "sdr";
}

/** The longest time between keyframes, in timescale units; 0 when the tables don't say, or every frame is one. */
function keyframeGap(samples: Buffer, maxFrame: number): number {
	const durations = boxAt(samples, "stts");
	const keyframes = boxAt(samples, "stss");
	if (!durations || !keyframes) return 0;
	const runs = durations.readUInt32BE(4);
	const count = keyframes.readUInt32BE(4);
	if (count === 0 || 8 + runs * 8 > durations.length || 8 + count * 4 > keyframes.length) return 0;
	let [longest, now, keyframeAt, sample, run, left, delta] = [0, 0, 0, 1, 0, 0, 0];
	const advance = (to: number): boolean => {
		while (sample < to) {
			if (left === 0) {
				if (run === runs) return false;
				left = durations.readUInt32BE(8 + run * 8);
				delta = Math.min(durations.readUInt32BE(12 + run * 8), maxFrame);
				run++;
				continue;
			}
			const step = Math.min(left, to - sample);
			sample += step;
			left -= step;
			now += step * delta;
		}
		return true;
	};
	for (let index = 0; index < count; index++) {
		if (!advance(keyframes.readUInt32BE(8 + index * 4))) return 0;
		longest = Math.max(longest, now - keyframeAt);
		keyframeAt = now;
	}
	advance(Number.POSITIVE_INFINITY);
	return Math.max(longest, now - keyframeAt);
}

// WebM element IDs, with their length marker.
const EBML_HEADER = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const SEEK_HEAD = 0x114d9b74;
const SEEK_TARGET = 0x53ab;
const SEEK_POSITION = 0x53ac;
const INFO = 0x1549a966;
const TIMESTAMP_SCALE = 0x2ad7b1;
const DURATION = 0x4489;
const TRACKS = 0x1654ae6b;
const TRACK_NUMBER = 0xd7;
const TRACK_TYPE = 0x83;
const TRACK_CODEC = 0x86;
const TRACK_VIDEO = 0xe0;
const PIXEL_WIDTH = 0xb0;
const PIXEL_HEIGHT = 0xba;
const CUES = 0x1c53bb6b;
const CUE_TIME = 0xb3;
const CUE_POSITIONS = 0xb7;
const CUE_TRACK = 0xf7;
const CLUSTER = 0x1f43b675;

interface ElementHeader {
	id: number;
	headerSize: number;
	/** Undefined for an element of unknown size, as a live recording writes. */
	size?: number;
}

function elementHeader(bytes: Buffer): ElementHeader | undefined {
	const id = vint(bytes, 4, true);
	const size = id && vint(bytes.subarray(id.width), 8, false);
	if (!id || !size) return undefined;
	const unbounded = size.value === 2 ** (7 * size.width) - 1;
	return { id: id.value, headerSize: id.width + size.width, ...(unbounded ? {} : { size: size.value }) };
}

function vint(bytes: Buffer, maxWidth: number, keepMarker: boolean): { value: number; width: number } | undefined {
	if (bytes.length === 0 || bytes[0] === 0) return undefined;
	const width = Math.clz32(bytes[0]) - 23;
	if (width > maxWidth || width > bytes.length) return undefined;
	let value = keepMarker ? bytes[0] : bytes[0] & (2 ** (8 - width) - 1);
	for (const byte of bytes.subarray(1, width)) value = value * 256 + byte;
	return { value, width };
}

function elements(body: Buffer): Array<{ id: number; body: Buffer }> {
	const found: Array<{ id: number; body: Buffer }> = [];
	for (let at = 0; at < body.length; ) {
		const element = elementHeader(body.subarray(at, at + 12));
		if (element?.size === undefined || at + element.headerSize + element.size > body.length) break;
		countParsed();
		found.push({ id: element.id, body: body.subarray(at + element.headerSize, at + element.headerSize + element.size) });
		at += element.headerSize + element.size;
	}
	return found;
}

function elementAt(body: Buffer | undefined, id: number): Buffer | undefined {
	return body && elements(body).find((element) => element.id === id)?.body;
}

function uint(body: Buffer | undefined): number {
	return body ? body.reduce((value, byte) => value * 256 + byte, 0) : 0;
}

async function webmFacts(handle: FileHandle, size: number): Promise<ArtifactVideoFacts> {
	const header = elementHeader(await readAt(handle, 0, 12));
	if (header?.size === undefined) return {};
	const segmentAt = header.headerSize + header.size;
	const segment = elementHeader(await readAt(handle, segmentAt, 12));
	if (segment?.id !== SEGMENT) return {};
	const start = segmentAt + segment.headerSize;
	const top = new Map<number, Buffer>();
	const read = async (offset: number): Promise<number | undefined> => {
		const element = elementHeader(await readAt(handle, offset, 12));
		if (!element || element.id === CLUSTER || element.size === undefined) return undefined;
		if ([SEEK_HEAD, INFO, TRACKS, CUES].includes(element.id) && !top.has(element.id)) {
			if (element.size > MAX_INDEX) return undefined;
			top.set(element.id, await readAt(handle, offset + element.headerSize, element.size));
		}
		return offset + element.headerSize + element.size;
	};
	let offset: number | undefined = start;
	for (let visits = 0; offset !== undefined && offset < size && !top.has(CUES) && visits < MAX_TOP_LEVEL; visits++) offset = await read(offset);
	parsed = 0;
	const cuesSeek = elements(top.get(SEEK_HEAD) ?? Buffer.alloc(0)).find((seek) => uint(elementAt(seek.body, SEEK_TARGET)) === CUES);
	const cuesAt = uint(elementAt(cuesSeek?.body, SEEK_POSITION));
	if (!top.has(CUES) && cuesAt > 0 && start + cuesAt < size) await read(start + cuesAt);

	const track = elements(top.get(TRACKS) ?? Buffer.alloc(0)).find((entry) => uint(elementAt(entry.body, TRACK_TYPE)) === 1)?.body;
	if (!track) return {};
	const pixels = elementAt(track, TRACK_VIDEO);
	const scale = uint(elementAt(top.get(INFO), TIMESTAMP_SCALE)) || 1e6;
	const length = elementAt(top.get(INFO), DURATION);
	const duration = length?.length === 4 ? length.readFloatBE(0) : length?.length === 8 ? length.readDoubleBE(0) : 0;
	const number = uint(elementAt(track, TRACK_NUMBER));
	const times = elements(top.get(CUES) ?? Buffer.alloc(0))
		.filter((point) => elements(point.body).some((field) => field.id === CUE_POSITIONS && uint(elementAt(field.body, CUE_TRACK)) === number))
		.map((point) => uint(elementAt(point.body, CUE_TIME)));
	const indexed = times.length > 0 && duration > 0;
	return {
		longerSide: Math.max(uint(elementAt(pixels, PIXEL_WIDTH)), uint(elementAt(pixels, PIXEL_HEIGHT))),
		codec: elementAt(track, TRACK_CODEC)?.toString("latin1").replace(/\0+$/, ""),
		seconds: (duration * scale) / 1e9,
		keyframeGap: indexed ? (times.reduce((longest, time, index) => Math.max(longest, (times[index + 1] ?? duration) - time), 0) * scale) / 1e9 : 0,
		// Where a WebM file keeps its cues is not reported, as in the daemon.
		...(indexed ? {} : { index: "none" as const }),
	};
}

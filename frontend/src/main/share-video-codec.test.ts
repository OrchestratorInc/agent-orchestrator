// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { browserLimitedVideoCodec, codecIn } from "./share-video-codec";

/** An ISO box: its size, type and body. */
function box(type: string, ...body: Buffer[]): Buffer {
	const inner = Buffer.concat(body);
	const header = Buffer.alloc(8);
	header.writeUInt32BE(8 + inner.length, 0);
	header.write(type, 4, "latin1");
	return Buffer.concat([header, inner]);
}

/** A movie box with one track whose sample descriptions name formats. */
function movie(...formats: string[]): Buffer {
	const entries = formats.map((format) => box(format, Buffer.alloc(78)));
	const counts = Buffer.alloc(8);
	counts.writeUInt32BE(formats.length, 4);
	return box("moov", box("mvhd", Buffer.alloc(100)), box("trak", box("tkhd", Buffer.alloc(84)), box("mdia", box("minf", box("stbl", box("stsd", counts, ...entries))))));
}

describe("browserLimitedVideoCodec", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "share-video-codec-"));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	const write = async (name: string, bytes: Buffer) => {
		const at = path.join(dir, name);
		await fs.writeFile(at, bytes);
		return at;
	};
	const ftyp = box("ftyp", Buffer.from("isom\0\0\0\0isom"));
	const mdat = box("mdat", Buffer.alloc(4096, 7));

	it("names HEVC and ProRes, wherever the movie box is", async () => {
		expect(await browserLimitedVideoCodec(await write("a.mp4", Buffer.concat([ftyp, movie("hvc1"), mdat])), "a.mp4")).toBe("hevc");
		// A camera's file puts the movie after its media.
		expect(await browserLimitedVideoCodec(await write("b.mov", Buffer.concat([ftyp, mdat, movie("apcn")])), "clips/b.MOV")).toBe("prores");
		expect(await browserLimitedVideoCodec(await write("c.m4v", Buffer.concat([ftyp, movie("dvh1")])), "c.m4v")).toBe("hevc");
	});

	it("says nothing of H.264, other kinds of file, and what it can't read", async () => {
		expect(await browserLimitedVideoCodec(await write("d.mp4", Buffer.concat([ftyp, movie("avc1", "mp4a"), mdat])), "d.mp4")).toBeUndefined();
		expect(await browserLimitedVideoCodec(await write("e.webm", Buffer.concat([ftyp, movie("hvc1")])), "e.webm")).toBeUndefined();
		// A box that claims more than the file holds.
		const broken = Buffer.concat([ftyp, box("mdat", Buffer.alloc(16))]);
		broken.writeUInt32BE(1 << 30, ftyp.length);
		expect(await browserLimitedVideoCodec(await write("f.mp4", broken), "f.mp4")).toBeUndefined();
		expect(await browserLimitedVideoCodec(path.join(dir, "gone.mp4"), "gone.mp4")).toBeUndefined();
	});

	it("reads a box with a 64-bit size", async () => {
		const large = Buffer.alloc(16 + 32);
		large.writeUInt32BE(1, 0);
		large.write("mdat", 4, "latin1");
		large.writeBigUInt64BE(BigInt(large.length), 8);
		expect(await browserLimitedVideoCodec(await write("g.mp4", Buffer.concat([ftyp, large, movie("hev1")])), "g.mp4")).toBe("hevc");
	});
});

describe("codecIn", () => {
	it("finds the codec in any track", () => {
		const body = movie("avc1");
		const second = box("trak", box("mdia", box("minf", box("stbl", box("stsd", Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), box("ap4h", Buffer.alloc(8)))))));
		expect(codecIn(Buffer.concat([body.subarray(8), second]))).toBe("prores");
		expect(codecIn(body.subarray(8))).toBeUndefined();
	});
	it("names no codec for a sample entry that runs past its box", () => {
		const counts = Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]);
		// An hvc1 entry claiming 4 KiB inside a box that holds 16 bytes of it.
		const entry = Buffer.alloc(16);
		entry.writeUInt32BE(4096, 0);
		entry.write("hvc1", 4, "latin1");
		expect(codecIn(box("stsd", counts, entry))).toBeUndefined();
		expect(codecIn(box("stsd", counts, box("hvc1", Buffer.alloc(8))))).toBe("hevc");
	});
});

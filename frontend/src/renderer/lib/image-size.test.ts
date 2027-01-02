// @vitest-environment node
import { describe, expect, it } from "vitest";
import { imagePixels } from "./image-size";

const bytes = (...parts: (number[] | string)[]) => Uint8Array.from(parts.flatMap((part) => typeof part === "string" ? [...part].map((character) => character.charCodeAt(0)) : part));
const be16 = (value: number) => [value >> 8, value & 0xff];
const be32 = (value: number) => [value >>> 24, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
const le16 = (value: number) => [value & 0xff, value >> 8];
const le32 = (value: number) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, value >>> 24];

describe("imagePixels", () => {
	it("reads a PNG's size", () => {
		expect(imagePixels(bytes([0x89], "PNG\r\n\x1a\n", be32(13), "IHDR", be32(30_000), be32(20_000)))).toBe(600_000_000);
	});

	it("reads a JPEG's size past its metadata", () => {
		const app1 = [0xff, 0xe1, ...be16(2 + 500), ...new Array(500).fill(0)];
		const frame = [0xff, 0xc2, ...be16(17), 8, ...be16(1_000), ...be16(2_000), 3];
		expect(imagePixels(bytes([0xff, 0xd8], app1, frame))).toBe(2_000_000);
	});

	it("counts a JPEG whose frame is not in its head as endless", () => {
		expect(imagePixels(bytes([0xff, 0xd8, 0xff, 0xe1], be16(1_000), new Array(100).fill(0)))).toBe(Number.POSITIVE_INFINITY);
		expect(imagePixels(bytes([0xff, 0xd8, 0xff, 0xe1, 0, 4, 0, 0, 0x12, 0x34]))).toBe(Number.POSITIVE_INFINITY);
	});

	it("reads GIF, BMP and WebP sizes", () => {
		expect(imagePixels(bytes("GIF89a", le16(640), le16(480)))).toBe(307_200);
		expect(imagePixels(bytes("BM", new Array(16).fill(0), le32(100), le32(-50 >>> 0)))).toBe(5_000);
		expect(imagePixels(bytes("RIFF", le32(30), "WEBPVP8X", le32(10), [0, 0, 0, 0], [0x0f, 0x27, 0], [0xcf, 0x07, 0]))).toBe(10_000 * 2_000);
	});

	it("does not count what is not a picture", () => {
		expect(imagePixels(bytes("<?xml version='1.0'?>"))).toBeUndefined();
		expect(imagePixels(new Uint8Array())).toBeUndefined();
	});
});

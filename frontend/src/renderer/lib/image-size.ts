/**
 * How many pixels a picture holds, from the start of its file: a small file
 * can name a picture the app would decode to gigabytes. Reads the formats the
 * app decodes: PNG, JPEG, GIF, BMP and WebP.
 */

/** The most of a picture read to find its size. A JPEG may put metadata first. */
export const IMAGE_HEAD_BYTES = 1024 * 1024;

const startsWith = (bytes: Uint8Array, signature: number[], at = 0) => signature.every((byte, index) => bytes[at + index] === byte);
const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));

/** JPEG markers that start a frame and carry its size. */
const FRAME_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegPixels(head: Uint8Array, view: DataView): number {
	let at = 2;
	while (at + 4 <= head.byteLength) {
		if (head[at] !== 0xff) return Number.POSITIVE_INFINITY;
		const marker = head[at + 1];
		if (marker === 0xff) {
			at += 1;
			continue;
		}
		// Markers without a length.
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
			at += 2;
			continue;
		}
		if (FRAME_MARKERS.has(marker)) return at + 9 <= head.byteLength ? view.getUint16(at + 5) * view.getUint16(at + 7) : Number.POSITIVE_INFINITY;
		at += 2 + view.getUint16(at + 2);
	}
	return Number.POSITIVE_INFINITY;
}

function webpPixels(head: Uint8Array, view: DataView): number {
	const chunk = ascii(head, 12, 4);
	if (chunk === "VP8 " && head.byteLength >= 30) return (view.getUint16(26, true) & 0x3fff) * (view.getUint16(28, true) & 0x3fff);
	if (chunk === "VP8L" && head.byteLength >= 25) {
		const bits = view.getUint32(21, true);
		return ((bits & 0x3fff) + 1) * (((bits >>> 14) & 0x3fff) + 1);
	}
	if (chunk === "VP8X" && head.byteLength >= 30) {
		const width = (head[24] | head[25] << 8 | head[26] << 16) + 1;
		const height = (head[27] | head[28] << 8 | head[29] << 16) + 1;
		return width * height;
	}
	return Number.POSITIVE_INFINITY;
}

/**
 * The picture's pixels, or undefined for bytes that are not a picture in one
 * of these formats. A picture whose size cannot be found in its head is
 * counted as endless.
 */
export function imagePixels(head: Uint8Array): number | undefined {
	const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
	if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
		return head.byteLength >= 24 ? view.getUint32(16) * view.getUint32(20) : Number.POSITIVE_INFINITY;
	}
	if (startsWith(head, [0xff, 0xd8, 0xff])) return jpegPixels(head, view);
	if (ascii(head, 0, 4) === "GIF8") return head.byteLength >= 10 ? view.getUint16(6, true) * view.getUint16(8, true) : Number.POSITIVE_INFINITY;
	if (ascii(head, 0, 2) === "BM") return head.byteLength >= 26 ? Math.abs(view.getInt32(18, true)) * Math.abs(view.getInt32(22, true)) : Number.POSITIVE_INFINITY;
	if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WEBP") return webpPixels(head, view);
	return undefined;
}

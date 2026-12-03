// @vitest-environment node
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { checkOfficeZip, OFFICE_ZIP_LIMITS, OfficeTooLargeError, withoutPictures } from "./office-zip";

const archive = (files: Record<string, string>, compression: "DEFLATE" | "STORE" = "DEFLATE") => {
	const zip = new JSZip();
	for (const [name, content] of Object.entries(files)) zip.file(name, content, { createFolders: false });
	return zip.generateAsync({ type: "uint8array", compression });
};

/** Rewrites the unpacked size the directory declares for the first entry. */
function declaring(bytes: Uint8Array, size: number): Uint8Array {
	const copy = bytes.slice();
	const view = new DataView(copy.buffer);
	view.setUint32(view.getUint32(copy.byteLength - 22 + 16, true) + 24, size, true);
	return copy;
}

const limits = { entries: 3, total: 2_000, xml: 1_000 };

describe("checkOfficeZip", () => {
	it.each(["DEFLATE", "STORE"] as const)("accepts an archive within the limits (%s)", async (compression) => {
		await expect(checkOfficeZip(await archive({ "a.xml": "x".repeat(500), "word/media/i.png": "y".repeat(900) }, compression), limits)).resolves.toEqual([]);
	});

	it("refuses text by what it holds, whatever its part is called", async () => {
		await expect(checkOfficeZip(await archive({ "word/media/a.png": ` \n<w>${"x".repeat(1_000)}</w>` }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
		await expect(checkOfficeZip(await archive({ "word/media/a.png": `<w>${"x".repeat(1_000)}</w>` }, "STORE"), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
		await expect(checkOfficeZip(await archive({ "a.xml": `<a>${"x".repeat(600)}`, "b.xml": `<b>${"x".repeat(600)}` }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
		await expect(checkOfficeZip(await archive({ "a.xml": " ".repeat(1_001) }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
	});

	it("counts a part named as text, whatever it holds", async () => {
		await expect(checkOfficeZip(await archive({ "ppt/theme/theme1.xml": "x".repeat(1_001) }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
		await expect(checkOfficeZip(await archive({ "ppt/media/a.png": "x".repeat(1_001) }), limits)).resolves.toEqual([]);
	});

	it("refuses an entry its local header names differently", async () => {
		const bytes = await archive({ "word/document.xml": "<w/>" });
		const local = bytes.indexOf("d".charCodeAt(0), 30);
		const renamed = bytes.slice();
		renamed[local] = "e".charCodeAt(0);
		await expect(checkOfficeZip(renamed, limits)).rejects.toThrow("Corrupted zip entry");
	});

	it("names pictures too large to show, and blanks them", async () => {
		const png = (width: number, height: number) => String.fromCharCode(0x89, ..."PNG\r\n\x1a\n".split("").map((c) => c.charCodeAt(0)), 0, 0, 0, 13, ..."IHDR".split("").map((c) => c.charCodeAt(0)), ...[width, height].flatMap((v) => [v >>> 24, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]));
		const zip = new JSZip();
		zip.file("ppt/media/huge.png", png(10_000, 10_000), { binary: true, createFolders: false });
		zip.file("ppt/media/small.png", png(100, 100), { binary: true, createFolders: false });
		zip.file("ppt/media/named.xml", png(10_000, 10_000), { binary: true, createFolders: false });
		const bytes = await zip.generateAsync({ type: "uint8array" });
		expect(await checkOfficeZip(bytes, { ...limits, total: 10_000 })).toEqual(["ppt/media/huge.png", "ppt/media/named.xml"]);
		const blanked = await JSZip.loadAsync(await withoutPictures(bytes, ["ppt/media/huge.png"]));
		expect((await blanked.file("ppt/media/huge.png")!.async("uint8array")).byteLength).toBeLessThan(100);
		expect(await blanked.file("ppt/media/small.png")!.async("binarystring")).toBe(png(100, 100));
	});

	it("allows Word far less text than Excel", () => {
		expect(OFFICE_ZIP_LIMITS.docx.xml).toBeLessThan(OFFICE_ZIP_LIMITS.xlsx.xml);
	});

	it("refuses text parts that unpack past their limit, and media past the total", async () => {
		await expect(checkOfficeZip(await archive({ "a.xml": `<a>${"x".repeat(1_001)}` }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
		await expect(checkOfficeZip(await archive({ "word/media/i.png": "x".repeat(1_900) }), limits)).resolves.toEqual([]);
		await expect(checkOfficeZip(await archive({ "word/media/i.png": "x".repeat(2_001) }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
	});

	it("refuses too many entries", async () => {
		await expect(checkOfficeZip(await archive({ a: "", b: "", c: "", d: "" }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
	});

	it("refuses an entry that unpacks to more than it declares", async () => {
		await expect(checkOfficeZip(declaring(await archive({ "a.xml": "x".repeat(50_000) }), 10), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
	});

	it.each([
		["empty", async () => new Uint8Array()],
		["not a zip", async () => new TextEncoder().encode("hello".repeat(50))],
		["password protected", async () => new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Array<number>(600).fill(0)])],
		["truncated", async () => {
			const bytes = await archive({ "a.xml": "x".repeat(500) });
			return bytes.slice(0, Math.floor(bytes.byteLength / 2));
		}],
		["prefixed", async () => new Uint8Array([1, 2, 3, ...await archive({ "a.xml": "x" })])],
	])("rejects a file that is %s as unreadable, not too large", async (_, make) => {
		const error = await checkOfficeZip(await make(), limits).then(() => null, (reason: unknown) => reason);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(OfficeTooLargeError);
	});
});

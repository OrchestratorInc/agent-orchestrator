// @vitest-environment node
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { checkOfficeZip, cutWordDocument, OFFICE_ZIP_LIMITS, OfficeTooLargeError, prepareOffice, WORD_XML } from "./office-zip";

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

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** A one-entry stored archive whose entry carries `extra` in its directory record. */
function storedWithExtra(name: string, data: Uint8Array, extra: Uint8Array): Uint8Array {
	const nameBytes = new TextEncoder().encode(name);
	const local = new Uint8Array(30 + nameBytes.byteLength + data.byteLength);
	const central = new Uint8Array(46 + nameBytes.byteLength + extra.byteLength);
	const end = new Uint8Array(22);
	const l = new DataView(local.buffer);
	const c = new DataView(central.buffer);
	const e = new DataView(end.buffer);
	l.setUint32(0, 0x04034b50, true);
	l.setUint16(4, 10, true);
	l.setUint32(14, crc32(data), true);
	l.setUint32(18, data.byteLength, true);
	l.setUint32(22, data.byteLength, true);
	l.setUint16(26, nameBytes.byteLength, true);
	local.set(nameBytes, 30);
	local.set(data, 30 + nameBytes.byteLength);
	c.setUint32(0, 0x02014b50, true);
	c.setUint16(4, 20, true);
	c.setUint16(6, 10, true);
	c.setUint32(16, crc32(data), true);
	c.setUint32(20, data.byteLength, true);
	c.setUint32(24, data.byteLength, true);
	c.setUint16(28, nameBytes.byteLength, true);
	c.setUint16(30, extra.byteLength, true);
	central.set(nameBytes, 46);
	central.set(extra, 46 + nameBytes.byteLength);
	e.setUint32(0, 0x06054b50, true);
	e.setUint16(8, 1, true);
	e.setUint16(10, 1, true);
	e.setUint32(12, central.byteLength, true);
	e.setUint32(16, local.byteLength, true);
	const out = new Uint8Array(local.byteLength + central.byteLength + end.byteLength);
	out.set(local);
	out.set(central, local.byteLength);
	out.set(end, local.byteLength + central.byteLength);
	return out;
}

/** Info-ZIP's Unicode Path field naming an entry first called `name` as `second`. */
function unicodePath(name: string, second: string): Uint8Array {
	const secondBytes = new TextEncoder().encode(second);
	const field = new Uint8Array(4 + 5 + secondBytes.byteLength);
	const view = new DataView(field.buffer);
	view.setUint16(0, 0x7075, true);
	view.setUint16(2, 5 + secondBytes.byteLength, true);
	view.setUint8(4, 1);
	view.setUint32(5, crc32(new TextEncoder().encode(name)), true);
	field.set(secondBytes, 9);
	return field;
}

describe("checkOfficeZip", () => {
	it.each(["DEFLATE", "STORE"] as const)("accepts an archive within the limits (%s)", async (compression) => {
		await expect(checkOfficeZip(await archive({ "a.xml": "x".repeat(500), "word/media/i.png": "y".repeat(900) }, compression), limits)).resolves.toEqual({ oversized: [], xml: 500 });
	});

	it("refuses text by what it holds, whatever its part is called", async () => {
		await expect(checkOfficeZip(await archive({ "word/media/a.png": ` \n<w>${"x".repeat(1_000)}</w>` }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
		await expect(checkOfficeZip(await archive({ "word/media/a.png": `<w>${"x".repeat(1_000)}</w>` }, "STORE"), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
		await expect(checkOfficeZip(await archive({ "a.xml": `<a>${"x".repeat(600)}`, "b.xml": `<b>${"x".repeat(600)}` }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
		await expect(checkOfficeZip(await archive({ "a.xml": " ".repeat(1_001) }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
	});

	it("counts a part named as text, whatever it holds", async () => {
		await expect(checkOfficeZip(await archive({ "ppt/theme/theme1.xml": "x".repeat(1_001) }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
		await expect(checkOfficeZip(await archive({ "ppt/media/a.png": "x".repeat(1_001) }), limits)).resolves.toMatchObject({ oversized: [] });
	});

	it("refuses an entry its local header names differently", async () => {
		const bytes = await archive({ "word/document.xml": "<w/>" });
		const local = bytes.indexOf("d".charCodeAt(0), 30);
		const renamed = bytes.slice();
		renamed[local] = "e".charCodeAt(0);
		await expect(checkOfficeZip(renamed, limits)).rejects.toThrow("Corrupted zip entry");
	});

	it("refuses an entry that carries a second name, which JSZip would read it by", async () => {
		const bytes = storedWithExtra("word/media/x.bin", new TextEncoder().encode("<w/>"), unicodePath("word/media/x.bin", "word/document.xml"));
		expect(Object.keys((await JSZip.loadAsync(bytes)).files)).toEqual(["word/document.xml"]);
		await expect(checkOfficeZip(bytes, limits)).rejects.toThrow("Unsupported zip entry");
		const other = new Uint8Array([0x0a, 0x00, 4, 0, 1, 2, 3, 4]);
		await expect(checkOfficeZip(storedWithExtra("word/document.xml", new TextEncoder().encode("<w/>"), other), limits)).resolves.toMatchObject({ oversized: [] });
	});

	it("refuses an entry named with dot or empty segments, which JSZip reads under another name", async () => {
		const text = new TextEncoder().encode("not XML until JSZip renames it");
		for (const name of ["word/document.xml/.", "a/../word/document.xml", "./word/document.xml", "word//document.xml", "word/document.xml/.."]) {
			const bytes = storedWithExtra(name, text, new Uint8Array());
			expect(Object.keys((await JSZip.loadAsync(bytes)).files), name).not.toContain(name);
			await expect(checkOfficeZip(bytes, limits), name).rejects.toThrow("Unsupported zip entry");
		}
		await expect(checkOfficeZip(storedWithExtra("word/media/", new Uint8Array(), new Uint8Array()), limits)).resolves.toMatchObject({ xml: 0 });
	});

	it("counts a part in UTF-16 as text, whatever it is called", async () => {
		const utf16 = (bom: number[], text: string, bigEndian: boolean) => {
			const bytes = new Uint8Array(bom.length + text.length * 2);
			bytes.set(bom);
			for (let index = 0; index < text.length; index += 1) bytes[bom.length + index * 2 + (bigEndian ? 1 : 0)] = text.charCodeAt(index);
			return bytes;
		};
		const xml = `<w>${"x".repeat(limits.xml)}</w>`;
		for (const part of [utf16([0xff, 0xfe], xml, false), utf16([0xfe, 0xff], xml, true), utf16([], xml, true)]) {
			await expect(checkOfficeZip(storedWithExtra("word/x.bin", part, new Uint8Array()), { ...limits, total: 10_000 })).rejects.toBeInstanceOf(OfficeTooLargeError);
		}
	});

	it("blanks only pictures JSZip knows by the same name", async () => {
		await expect(prepareOffice(await archive({ "ppt/media/a.png": "x" }), "pptx", { oversized: ["ppt/media/b.png"], xml: 0 })).rejects.toThrow("Corrupted zip entry");
	});

	it("names pictures too large to show, and blanks them", async () => {
		const png = (width: number, height: number) => String.fromCharCode(0x89, ..."PNG\r\n\x1a\n".split("").map((c) => c.charCodeAt(0)), 0, 0, 0, 13, ..."IHDR".split("").map((c) => c.charCodeAt(0)), ...[width, height].flatMap((v) => [v >>> 24, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]));
		const zip = new JSZip();
		zip.file("ppt/media/huge.png", png(10_000, 10_000), { binary: true, createFolders: false });
		zip.file("ppt/media/small.png", png(100, 100), { binary: true, createFolders: false });
		zip.file("ppt/media/named.xml", png(10_000, 10_000), { binary: true, createFolders: false });
		const bytes = await zip.generateAsync({ type: "uint8array" });
		const check = await checkOfficeZip(bytes, { ...limits, total: 10_000 });
		expect(check.oversized).toEqual(["ppt/media/huge.png", "ppt/media/named.xml"]);
		const prepared = await prepareOffice(bytes, "pptx", { ...check, oversized: ["ppt/media/huge.png"] });
		expect(prepared.cut).toBe(false);
		const blanked = await JSZip.loadAsync(prepared.bytes);
		expect((await blanked.file("ppt/media/huge.png")!.async("uint8array")).byteLength).toBeLessThan(100);
		expect(await blanked.file("ppt/media/small.png")!.async("binarystring")).toBe(png(100, 100));
	});

	it("reads more Word text than it draws, and less than Excel", () => {
		expect(WORD_XML).toBeLessThan(OFFICE_ZIP_LIMITS.docx.xml);
		expect(OFFICE_ZIP_LIMITS.docx.xml).toBeLessThan(OFFICE_ZIP_LIMITS.xlsx.xml);
	});

	it("refuses text parts that unpack past their limit, and media past the total", async () => {
		await expect(checkOfficeZip(await archive({ "a.xml": `<a>${"x".repeat(1_001)}` }), limits)).rejects.toBeInstanceOf(OfficeTooLargeError);
		await expect(checkOfficeZip(await archive({ "word/media/i.png": "x".repeat(1_900) }), limits)).resolves.toMatchObject({ oversized: [] });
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

describe("cutWordDocument", () => {
	const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
	const table = `<w:tbl><w:tr><w:tc>${paragraph("cell one")}${paragraph("cell two")}</w:tc></w:tr></w:tbl>`;
	const settings = '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>';
	const document = (body: string) => `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${body}${settings}</w:body></w:document>`;

	it("leaves a document that fits", () => {
		expect(cutWordDocument(document(paragraph("a")), 10_000)).toBeUndefined();
	});

	it("keeps whole blocks up to the room, and the page settings", () => {
		const xml = document(paragraph("first") + table + paragraph("x".repeat(1_000)));
		const cut = cutWordDocument(xml, xml.length - 500)!;
		expect(cut).toBe(document(paragraph("first") + table));
		const tight = cutWordDocument(xml, document(paragraph("first")).length + 20)!;
		expect(tight).toBe(document(paragraph("first")));
	});

	it("keeps no block when none fits, and finds a body under another prefix", () => {
		const xml = document(paragraph("x".repeat(1_000))).replaceAll("w:", "x:");
		expect(cutWordDocument(xml, 300)).toBe(document("").replaceAll("w:", "x:"));
	});

	it("keeps page settings with a tracked change whole, and only the body's own", () => {
		const tracked = '<w:sectPr><w:pgSz w:w="12240"/><w:sectPrChange w:id="1"><w:sectPr><w:pgSz w:w="11906"/></w:sectPr></w:sectPrChange></w:sectPr>';
		const body = (blocks: string) => `<w:document xmlns:w="w"><w:body>${blocks}${tracked}</w:body></w:document>`;
		const xml = body(paragraph("first") + paragraph("x".repeat(1_000)));
		expect(cutWordDocument(xml, xml.length - 500)).toBe(body(paragraph("first")));
		// Settings inside the last paragraph belong to it, so none are kept apart from it.
		const inner = `<w:document xmlns:w="w"><w:body>${paragraph("first")}<w:p><w:pPr>${settings}</w:pPr>${"x".repeat(1_000)}</w:p></w:body></w:document>`;
		expect(cutWordDocument(inner, inner.length - 500)).toBe(`<w:document xmlns:w="w"><w:body>${paragraph("first")}</w:body></w:document>`);
	});

	it("measures the room in bytes of UTF-8, not characters", () => {
		const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
		const two = document(paragraph("日".repeat(100)) + paragraph("😀".repeat(100)));
		const xml = document(paragraph("日".repeat(100)) + paragraph("😀".repeat(100)) + paragraph("語".repeat(100)));
		expect(cutWordDocument(xml, bytes(xml))).toBeUndefined();
		expect(cutWordDocument(xml, bytes(xml) - 1)).toBe(two);
		expect(cutWordDocument(xml, bytes(two))).toBe(two);
		expect(cutWordDocument(xml, bytes(two) - 1)).toBe(document(paragraph("日".repeat(100))));
		// In characters the whole document is shorter than the room.
		expect(xml.length).toBeLessThan(bytes(two) - 1);
	});
});

describe("prepareOffice", () => {
	it("leaves a file with nothing to do as it is", async () => {
		const bytes = await archive({ "word/document.xml": "<w/>" });
		expect(await prepareOffice(bytes, "docx", { oversized: [], xml: 4 })).toEqual({ bytes, cut: false });
		expect((await prepareOffice(bytes, "xlsx", { oversized: ["xl/media/a.png"], xml: 4 })).bytes).toBe(bytes);
	});

	it("cuts a long Word document to its start, leaving room for its other text", async () => {
		const body = Array.from({ length: 2_000 }, (_, index) => `<w:p><w:r><w:t>${String(index).padEnd(5_000, "x")}</w:t></w:r></w:p>`).join("");
		const xml = `<w:document xmlns:w="w"><w:body>${body}</w:body></w:document>`;
		const styles = "<w:styles/>".padEnd(1_000_000, " ");
		const bytes = await archive({ "word/document.xml": xml, "word/styles.xml": styles });
		const prepared = await prepareOffice(bytes, "docx", { oversized: [], xml: xml.length + styles.length });
		expect(prepared.cut).toBe(true);
		const cut = await (await JSZip.loadAsync(prepared.bytes)).file("word/document.xml")!.async("string");
		expect(cut.length).toBeLessThanOrEqual(WORD_XML - styles.length);
		expect(cut.length).toBeGreaterThan(WORD_XML - styles.length - 6_000);
		expect(cut.endsWith("</w:p></w:body></w:document>")).toBe(true);
	});

	it("says a Word document is too large when its other text fills the room", async () => {
		const bytes = await archive({ "word/document.xml": "<w:document><w:body/></w:document>" });
		await expect(prepareOffice(bytes, "docx", { oversized: [], xml: WORD_XML + 100 })).rejects.toBeInstanceOf(OfficeTooLargeError);
	});

	const encoded = (text: string) => new TextEncoder().encode(text).byteLength;
	const longDocument = (text: string) =>
		`<w:document xmlns:w="w"><w:body>${Array.from({ length: 2_000 }, () => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`;
	const rels = (type: string, target: string) =>
		`<?xml version="1.0"?><Relationships xmlns="r"><!-- <Relationship Type="${type}" Target="word/comment.xml"/> --><Relationship Id="rId1" Type="${type}" Target="${target}"/></Relationships>`;
	const officeDocument = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";

	it("cuts a long document in a script of several bytes a character to its start", async () => {
		// 12 MB of text in 4 M characters, with 1 MB of other text.
		const xml = longDocument("日".repeat(2_000));
		const styles = "<w:styles/>".padEnd(1_000_000, " ");
		const bytes = await archive({ "word/document.xml": xml, "word/styles.xml": styles });
		const prepared = await prepareOffice(bytes, "docx", { oversized: [], xml: encoded(xml) + styles.length });
		expect(prepared.cut).toBe(true);
		const cut = await (await JSZip.loadAsync(prepared.bytes)).file("word/document.xml")!.async("string");
		expect(encoded(cut)).toBeLessThanOrEqual(WORD_XML - styles.length);
		expect(encoded(cut)).toBeGreaterThan(WORD_XML - styles.length - 7_000);
	});

	it("cuts the main document its relationship names", async () => {
		const xml = longDocument("x".repeat(5_000));
		const bytes = await archive({ "_rels/.rels": rels(officeDocument, "/word/document2.xml"), "word/document2.xml": xml, "word/comment.xml": "<w:comments/>" });
		const prepared = await prepareOffice(bytes, "docx", { oversized: [], xml: xml.length });
		expect(prepared.cut).toBe(true);
		const zip = await JSZip.loadAsync(prepared.bytes);
		expect(encoded(await zip.file("word/document2.xml")!.async("string"))).toBeLessThanOrEqual(WORD_XML);
		expect(zip.file("word/document.xml")).toBeNull();
		expect(await zip.file("word/comment.xml")!.async("string")).toBe("<w:comments/>");
	});

	it("says a long document is too large when its main part cannot be found or cut", async () => {
		const xml = longDocument("x".repeat(5_000));
		const check = { oversized: [], xml: xml.length };
		const missing = await archive({ "_rels/.rels": rels(officeDocument, "word/missing.xml"), "word/document.xml": xml });
		await expect(prepareOffice(missing, "docx", check)).rejects.toBeInstanceOf(OfficeTooLargeError);
		const untargeted = await archive({ "_rels/.rels": rels(officeDocument, "word/document.xml").replace(' Target="word/document.xml"', ""), "word/document.xml": xml });
		await expect(prepareOffice(untargeted, "docx", check)).rejects.toBeInstanceOf(OfficeTooLargeError);
		const bodiless = await archive({ "word/document.xml": "<w:document>".padEnd(1_000, " ") });
		await expect(prepareOffice(bodiless, "docx", { oversized: [], xml: WORD_XML + 100 })).rejects.toBeInstanceOf(OfficeTooLargeError);
	});

	it("takes Word's usual part when the relationship is spelled another way, as docx-preview does", async () => {
		const xml = longDocument("x".repeat(5_000));
		const strict = "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument";
		const bytes = await archive({ "_rels/.rels": rels(strict, "word/other.xml"), "word/document.xml": xml });
		expect((await prepareOffice(bytes, "docx", { oversized: [], xml: xml.length })).cut).toBe(true);
	});
});

it.each(["<!--", "<?", "<![CDATA[", "<w:body"])("is not slowed by %s that never closes in a long document", (open) => {
	const start = performance.now();
	cutWordDocument(`<w:body>${open.repeat(300_000)}</w:body>`, 1_000);
	cutWordDocument(open.repeat(300_000), 1_000);
	expect(performance.now() - start).toBeLessThan(5_000);
});

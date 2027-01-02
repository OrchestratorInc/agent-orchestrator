import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { DocumentUnreadableError, readDocumentText } from "./document-text";

const LIMIT = 100_000;
const zip = (files: Record<string, string>) => {
	const archive = new JSZip();
	for (const [name, content] of Object.entries(files)) archive.file(name, content, { createFolders: false });
	return archive.generateAsync({ type: "uint8array", compression: "DEFLATE" });
};
const bytes = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0));
const rtf = async (body: string) => (await readDocumentText(bytes(body), "rtf", LIMIT)).text;

const container = '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>';
const book = (extra: Record<string, string> = {}) => zip({
	mimetype: "application/epub+zip",
	"META-INF/container.xml": container,
	"OEBPS/book.opf": '<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="b" href="text/two.xhtml"/><item id="a" href="text/one%20a.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
	"OEBPS/text/one a.xhtml": '<html xmlns="http://www.w3.org/1999/xhtml"><head><title/><script>window.__ran = true</script></head><body><h1>One</h1><p>First\n  <b>bold</b> line<br/>next</p><script>window.__ran = true</script><ul><li>item</li></ul></body></html>',
	"OEBPS/text/two.xhtml": '<html><body><p>Unclosed &nbsp;<img src="https://example.invalid/x.png" onerror="window.__ran = true"><p>Two</body></html>',
	...extra,
});

const odt = (content: string, manifest = "<manifest/>") => zip({
	"content.xml": `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:body><office:text>${content}</office:text></office:body></office:document-content>`,
	"META-INF/manifest.xml": manifest,
});

describe("RTF", () => {
	it("reads words, lines and characters, and leaves out everything that is not text", async () => {
		expect(await rtf(String.raw`{\rtf1\ansi\ansicpg1252{\fonttbl{\f0\fcharset0 Arial;}{\f1\fcharset204 Arial;}}{\info{\title Hidden}}{\*\generator Hidden}{\pict\pngblip 89504e47}\f0 Caf\'e9 \u8212?dash\par {\b bold} \{x\}\tab y\line{\f1 \'cf\'f0}{\field{\*\fldinst HYPERLINK "https://example.invalid"}{\fldrslt link}}{\v hidden}}`))
			.toBe("Café —dash\nbold {x}\ty\nПрlink");
	});

	it("reads multi-byte code pages and skips binary data", async () => {
		expect(await rtf(String.raw`{\rtf1\ansicpg932 \'93\'fa\'96\'7b{\*\x\bin3 }}}}ok}`)).toBe("日本ok");
	});

	it("separates adjacent values for margin- and indent-relative position tabs", async () => {
		for (const word of ["pmartabql", "pmartabqc", "pmartabqr", "pindtabql", "pindtabqc", "pindtabqr"]) {
			expect(await rtf(`{\\rtf1 120\\${word} 45}`)).toBe("120\t45");
		}
	});

	it("reads a long multi-byte paragraph whole, and stops at the limit", async () => {
		const long = bytes(`{\\rtf1\\ansicpg932 x${"\x93\xfa".repeat(70_000)}}`);
		expect(await readDocumentText(long, "rtf", 3 * LIMIT)).toEqual({ text: `x${"日".repeat(70_000)}`, more: false });
		expect(await readDocumentText(long, "rtf", 10)).toEqual({ text: `x${"日".repeat(3)}`, more: true });
	});

	it("keeps deleted text hidden whatever is said about hidden text, and hidden text whatever is said about deleted", async () => {
		expect(await rtf(String.raw`{\rtf1 a{\deleted\v0 gone}{\v\deleted0 gone}{\v\deleted gone\v0 gone\deleted0 b}}`)).toBe("ab");
	});

	it("joins a surrogate pair written in halves, and never cuts one", async () => {
		const smile = bytes(String.raw`{\rtf1 a\u-10179?\u-8704?}`);
		expect(await readDocumentText(smile, "rtf", 5)).toEqual({ text: "a😀", more: false });
		expect(await readDocumentText(smile, "rtf", 4)).toEqual({ text: "a", more: true });
	});

	it("lets other work run while it reads, and stops when the reader closes", async () => {
		const long = bytes(`{\\rtf1 {\\pict ${"00".repeat(8_000_000)}}end}`);
		const closed = new AbortController();
		const reading = readDocumentText(long, "rtf", LIMIT, closed.signal);
		setTimeout(() => closed.abort());
		await expect(reading).rejects.toThrow("aborted");
	});

	it("refuses a file that is not RTF, ends early or nests without end", async () => {
		await expect(rtf(`{\\rtf1 ${"{".repeat(20_000)}${"}".repeat(20_000)}}`)).rejects.toThrow(DocumentUnreadableError);
		await expect(rtf("hello")).rejects.toThrow(DocumentUnreadableError);
		await expect(rtf(String.raw`{\rtf1 cut`)).rejects.toThrow(DocumentUnreadableError);
	});
});

describe("ODT", () => {
	it("reads paragraphs, spacing and tables, without deleted text or comments", async () => {
		const file = await odt('<text:tracked-changes><text:p>deleted</text:p></text:tracked-changes><text:h>Title</text:h><text:p>a<text:s text:c="3"/>b<text:tab/><text:span>c</text:span><office:annotation><text:p>comment</text:p></office:annotation></text:p><text:p/><table:table><table:table-row><table:table-cell><text:p>x</text:p><text:p>y</text:p></table:table-cell><table:table-cell><text:p>z<office:annotation><text:p>comment</text:p></office:annotation></text:p></table:table-cell></table:table-row></table:table>');
		expect((await readDocumentText(file, "odt", LIMIT)).text).toBe("Title\na   b\tc\n\nx y\tz");
	});

	it("stops at the limit", async () => {
		expect(await readDocumentText(await odt(`<text:p>${"x".repeat(50)}</text:p>`), "odt", 10)).toEqual({ text: "x".repeat(10), more: true });
	});

	it("reads notes and nested tables on one line, and says when a table is cut", async () => {
		const row = (...cells: string[]) => `<table:table><table:table-row>${cells.map((cell) => `<table:table-cell>${cell}</table:table-cell>`).join("")}</table:table-row></table:table>`;
		const note = "<text:note><text:note-citation>1</text:note-citation><text:note-body><text:p> see</text:p><text:p>here</text:p></text:note-body></text:note>";
		const file = await odt(`<text:p>a${note}b</text:p>${row(`<text:p>c${note}</text:p>`, row("<text:p>d</text:p>", "<text:p>e</text:p>"), `<text:p>f<text:s text:c="200"/>tail</text:p>`)}`);
		expect(await readDocumentText(file, "odt", LIMIT)).toEqual({ text: "a [see here]b\nc [see here]\td e\tf tail", more: false });
		expect(await readDocumentText(file, "odt", 36)).toEqual({ text: "a [see here]b\nc [see here]\td e\tf tai", more: true });
	});

	it("shows what list and combo boxes hold now, and never a hidden or password control", async () => {
		const list = (id: string, ...options: string[]) => `<form:listbox xml:id="${id}">${options.map((option) => `<form:option ${option}/>`).join("")}</form:listbox>`;
		const draft = 'form:label="Draft" form:selected="true"';
		const forms = [
			list("changed", draft, 'form:label="Approved" form:current-selected="true"'),
			list("cleared", draft),
			list("several", 'form:label="A" form:current-selected="true"', 'form:label="B"', 'form:label="C" form:current-selected="true"'),
			'<form:combobox form:id="combo" form:value="Low" form:current-value="High"/><form:combobox form:id="emptied" form:value="Low"/>',
			'<form:combobox form:id="invisible" form:current-value="SECRET"><form:properties><form:property form:property-name="EnableVisible" office:boolean-value="false"/></form:properties></form:combobox>',
			'<form:password form:id="password" form:value="SECRET" form:current-value="SECRET"/><form:hidden form:id="hidden" form:value="SECRET"/>',
		].join("");
		const shown = ["changed", "cleared", "several", "combo", "emptied", "invisible", "password", "hidden"].map((id) => `<text:p>${id}:<draw:control text:anchor-type="as-char" draw:control="${id}"/>.</text:p>`).join("");
		const file = await odt(`<office:forms><form:form>${forms}</form:form></office:forms>${shown}`);
		expect((await readDocumentText(file, "odt", LIMIT)).text).toBe("changed:Approved.\ncleared:.\nseveral:A, C.\ncombo:High.\nemptied:.\ninvisible:.\npassword:.\nhidden:.");
		expect(await readDocumentText(file, "odt", 12)).toEqual({ text: "changed:Appr", more: true });
	});

	it("refuses password-protected, entity-declaring and damaged files", async () => {
		await expect(readDocumentText(await odt("", "<manifest><m:encryption-data/></manifest>"), "odt", LIMIT)).rejects.toThrow(DocumentUnreadableError);
		await expect(readDocumentText(await zip({ "content.xml": '<!DOCTYPE a [<!ENTITY b "c">]><a>&b;</a>' }), "odt", LIMIT)).rejects.toThrow(DocumentUnreadableError);
		await expect(readDocumentText(bytes("not a zip, but long enough to look"), "odt", LIMIT)).rejects.toThrow();
	});
});

describe("EPUB", () => {
	it("reads the chapters in reading order, running and loading nothing", async () => {
		const { text } = await readDocumentText(await book(), "epub", LIMIT);
		expect(text).toBe("One\n\nFirst bold line\nnext\n\n• item\n\nUnclosed \u00a0\n\nTwo");
		expect((window as { __ran?: boolean }).__ran).toBeUndefined();
	});

	it("reads a chapter once however often the book lists it", async () => {
		const file = await book({ "OEBPS/book.opf": `<package><manifest><item id="b" href="text/two.xhtml"/></manifest><spine>${'<itemref idref="b"/>'.repeat(3)}</spine></package>` });
		expect((await readDocumentText(file, "epub", LIMIT)).text).toBe("Unclosed \u00a0\n\nTwo");
	});

	it("reads a book whose fonts alone are encrypted, and refuses one whose chapters are", async () => {
		const locked = (path: string) => ({ "META-INF/encryption.xml": `<encryption><CipherReference URI="${path}"/></encryption>` });
		expect((await readDocumentText(await book(locked("OEBPS/font.otf")), "epub", LIMIT)).text).toContain("Two");
		await expect(readDocumentText(await book(locked("OEBPS/text/two.xhtml")), "epub", LIMIT)).rejects.toThrow(DocumentUnreadableError);
	});

	const page = (text: string) => `<html><body><p>${text}</p></body></html>`;
	const chapters = (hrefs: string[], extra: Record<string, string>) => book({
		"OEBPS/book.opf": `<package><manifest>${hrefs.map((href, index) => `<item id="c${index}" href="${href}"/>`).join("")}</manifest><spine>${hrefs.map((_, index) => `<itemref idref="c${index}"/>`).join("")}</spine></package>`,
		...extra,
	});

	it("reads chapters whose names hold a literal percent sign, preferring the decoded name", async () => {
		const file = await chapters(["text/100%.xhtml#start", "text/100%20done.xhtml", "text/both%20a.xhtml"], {
			"OEBPS/text/100%.xhtml": page("Bare"),
			"OEBPS/text/100%20done.xhtml": page("Literal"),
			"OEBPS/text/both a.xhtml": page("Decoded"),
			"OEBPS/text/both%20a.xhtml": page("Wrong"),
		});
		expect((await readDocumentText(file, "epub", LIMIT)).text).toBe("Bare\n\nLiteral\n\nDecoded");
	});

	it("refuses protected chapters whose names hold a literal percent sign", async () => {
		for (const name of ["text/100%.xhtml", "text/100%20done.xhtml"]) {
			const file = await chapters(["text/two.xhtml", name], {
				[`OEBPS/${name}`]: page("Locked"),
				"META-INF/encryption.xml": `<encryption><CipherReference URI="OEBPS/${name}"/></encryption>`,
			});
			await expect(readDocumentText(file, "epub", LIMIT)).rejects.toThrow(DocumentUnreadableError);
		}
	});

	it("keeps literal names inside the archive", async () => {
		const file = await chapters(["http://evil/100%25.xhtml", "%2e%2e/%2e%2e/up%.xhtml", "%252e%252e%252fout.xhtml", "text/two.xhtml"], {
			"100%25.xhtml": page("Host"),
			"out.xhtml": page("Out"),
			"up%.xhtml": page("Up"),
		});
		expect((await readDocumentText(file, "epub", LIMIT)).text).toBe("Unclosed \u00a0\n\nTwo");
	});
});

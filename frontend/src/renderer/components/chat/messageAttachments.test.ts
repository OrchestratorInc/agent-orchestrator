// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	attachmentMimeType,
	attachmentPreviewKind,
	attachmentTypeLabel,
	decodeTextBytes,
	formatAttachmentSize,
	labelInlineImages,
	proseBesideImages,
	removeInlineImagePath,
	spawnAttachmentPaths,
	splitInlineImagePaths,
	stagedAttachmentParts,
	withAttachmentReferences,
	withSpawnAttachmentReferences,
} from "./messageAttachments";

const a = ".ao/attachments/attachment-a.png";
const b = ".ao/attachments/attachment-b.png";

describe("file chip details", () => {
	it("reads a type from the file's extension, and none when it has none", () => {
		expect(attachmentTypeLabel("report.final.pdf")).toBe("PDF");
		expect(attachmentTypeLabel("Makefile")).toBeUndefined();
		expect(attachmentTypeLabel("notes.not-an-extension")).toBeUndefined();
	});

	it("previews shell and Windows scripts as text", () => {
		for (const path of ["deploy.sh", "setup.ps1", "build.bat", "run.CMD"]) expect(attachmentPreviewKind(path)).toBe("text");
		expect(attachmentPreviewKind("tool.exe")).toBeUndefined();
	});

	it("stages Windows scripts under their own extension, which the browser gives no type", () => {
		const types = [{ name: "setup.ps1", type: "" }, { name: "build.BAT", type: "" }, { name: "run.cmd", type: "application/octet-stream" }].map(attachmentMimeType);
		expect(types).toEqual(["application/x-powershell", "application/x-bat", "application/x-bat"]);
		expect(spawnAttachmentPaths(types)).toEqual([".ao/attachments/attachment-1.ps1", ".ao/attachments/attachment-2.bat", ".ao/attachments/attachment-3.bat"]);
		expect(attachmentMimeType({ name: "notes", type: "" })).toBe("application/octet-stream");
		expect(attachmentMimeType({ name: "sample.constructor", type: "" })).toBe("application/octet-stream");
		expect(attachmentMimeType({ name: "a.png", type: "image/png" })).toBe("image/png");
	});

	it("decodes a UTF-16 script by its byte order mark", () => {
		const utf16le = Uint8Array.from([0xff, 0xfe, ..."Get-Date".split("").flatMap((char) => [char.charCodeAt(0), 0])]);
		const utf16be = Uint8Array.from([0xfe, 0xff, ..."echo".split("").flatMap((char) => [0, char.charCodeAt(0)])]);
		expect(decodeTextBytes(utf16le)).toBe("Get-Date");
		expect(decodeTextBytes(utf16be)).toBe("echo");
		expect(decodeTextBytes(new TextEncoder().encode("\ufeffWrite-Host é"))).toBe("Write-Host é");
		expect(() => decodeTextBytes(Uint8Array.from([0xff]), false, true)).toThrow();
		const cutEmoji = Uint8Array.from([0xff, 0xfe, 0x61, 0x00, 0x3d, 0xd8]);
		expect(decodeTextBytes(cutEmoji, true)).toBe("a");
	});

	it("scales a size to the unit that reads best", () => {
		expect(formatAttachmentSize(300)).toBe("300 B");
		expect(formatAttachmentSize(2048)).toBe("2.0 KB");
		expect(formatAttachmentSize(3 * 1024 * 1024)).toBe("3.0 MB");
	});
});

describe("which files the app can show", () => {
	it.each([
		["text", ["a.txt", "a.md", "a.csv", "a.json", "a.html", "a.scss", "a.c", "a.cpp", "a.h", "A.java", "a.kt", "a.swift", "a.php", ".env", ".env.local", "Dockerfile"]],
		["pdf", ["a.PDF"]],
		["audio", ["a.mp3", "a.wav", "a.m4a"]],
		["docx", ["a.docx"]],
		["xlsx", ["a.xlsx"]],
		["pptx", ["a.pptx"]],
		["odt", ["a.odt"]],
		["rtf", ["a.rtf"]],
		["epub", ["a.epub"]],
		[undefined, ["a.zip", "a.doc", "a.bin", "a.html.zip", "a"]],
	])("shows as %s", (kind, names) => {
		expect(names.map(attachmentPreviewKind)).toEqual(names.map(() => kind));
	});
});

describe("inline image paths", () => {
	it("leaves a staged path inside a longer path as text", () => {
		expect(splitInlineImagePaths(`/wt/${a} and ${a}`)).toEqual([{ text: `/wt/${a} and ` }, { path: a }]);
	});

	it("sends no prose for a message that is only its images", () => {
		expect(proseBesideImages(`${a} ${b}`, [a, b])).toBe("");
	});

	// Only the editor knows which paths are chips; a typed path is the user's text.
	it("sends a typed path untouched, attached or not", () => {
		expect(proseBesideImages(`No, look at ${b} again`, [a])).toBe(`No, look at ${b} again`);
		expect(proseBesideImages(`see\n${b}\nthanks`, [])).toBe(`see\n${b}\nthanks`);
		expect(proseBesideImages(b, [])).toBe(b);
	});

	it("labels attached inline images for one-line surfaces, numbered in attachment order", () => {
		expect(labelInlineImages(`make ${b} like ${a}`, [a, b])).toBe("make [Image 2] like [Image 1]");
		expect(labelInlineImages(`see ${a}`, [])).toBe(`see ${a}`);
	});
});

describe("removeInlineImagePath", () => {
	it("drops the image with one following space, as removing its chip does", () => {
		expect(removeInlineImagePath(`compare ${a} with ${b} `, a)).toBe(`compare with ${b} `);
		expect(removeInlineImagePath(`compare ${a} `, a)).toBe("compare ");
	});

	it("drops every occurrence, on every line, and leaves line breaks and other images", () => {
		expect(removeInlineImagePath(`${a} first\nthen ${a}\n${b} kept`, a)).toBe("first\nthen \n" + `${b} kept`);
	});

	it("leaves text without that image untouched, including a longer path containing it", () => {
		expect(removeInlineImagePath(`see /wt/${a} and ${b}`, a)).toBe(`see /wt/${a} and ${b}`);
		expect(removeInlineImagePath("plain words", a)).toBe("plain words");
	});
});

describe("new chat attachment paths", () => {
	it("names files as the daemon stages them", () => {
		expect(spawnAttachmentPaths(["image/png", "image/jpeg", "text/plain", "text/markdown", "application/x-thing"])).toEqual([
			".ao/attachments/attachment-1.png",
			".ao/attachments/attachment-2.jpg",
			".ao/attachments/attachment-3.txt",
			".ao/attachments/attachment-4.md",
			".ao/attachments/attachment-5.x-thing",
		]);
	});

	it("writes references the message tiles read back", () => {
		const text = withSpawnAttachmentReferences("look at this", [".ao/attachments/attachment-1.png"]);
		expect(text).toBe("look at this\n\nAttached files (read these files in the workspace for context):\n- .ao/attachments/attachment-1.png");
		expect(stagedAttachmentParts(text).attachments).toEqual([".ao/attachments/attachment-1.png"]);
		expect(withSpawnAttachmentReferences("no files", [])).toBe("no files");
	});

	it("reads the composer's images and spawn's files when a brief carries both blocks", () => {
		const text = withSpawnAttachmentReferences(withAttachmentReferences(`compare ${a} ${b}`, [a, b]), [".ao/attachments/attachment-1.png"]);
		expect(stagedAttachmentParts(text)).toEqual({ body: `compare ${a} ${b}`, attachments: [a, b, ".ao/attachments/attachment-1.png"] });
	});
});

it("separates a quoted basename from the file path and rejects names that could be paths", () => {
	const name = 'report "五" (name 1).txt';
	const path = ".ao/attachments/attachment-2.txt";
	const brief = (label: string) => `Attached files (read these files in the workspace for context):\n- ${path} (name ${JSON.stringify(label)})`;
	expect(stagedAttachmentParts(brief(name))).toEqual({ body: "", attachments: [path], names: { [path]: name } });
	for (const bad of ["../other", "x\\z", ".", "..", "line\nbreak"]) {
		expect(stagedAttachmentParts(brief(bad))).toEqual({ body: brief(bad), attachments: [] });
	}
});

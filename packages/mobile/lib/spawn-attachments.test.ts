import { describe, expect, it, vi } from "vitest";
import { pendingSpawnItems, trayFileKey, appendSpawnAttachments, joinAttachmentErrors, pastedSpawnAttachments, photoPickerAttachment, readSpawnAttachments, spawnAttachmentPreview } from "./spawn-attachments";

describe("appendSpawnAttachments", () => {
	it("keeps accepted files and reports files that exceed the per-file limit", () => {
		const result = appendSpawnAttachments(
			[{ name: "brief.txt", mimeType: "text/plain", data: "YQ==", bytes: 1 }],
			[
				{ name: "notes.md", mimeType: "text/markdown", data: "Yg==", bytes: 1 },
				{ name: "archive.zip", mimeType: "application/zip", data: "Yw==", bytes: 50 * 1024 * 1024 + 1 },
			],
		);

		expect(result.attachments.map((item) => item.name)).toEqual(["brief.txt", "notes.md"]);
		expect(result.error).toBe("archive.zip must be under 50 MB.");
	});

	it("holds files to a smaller limit where Cloud takes less, naming it", () => {
		const result = appendSpawnAttachments([], [
			{ name: "small.pdf", mimeType: "application/pdf", data: "YQ==", bytes: 25 * 1024 * 1024 },
			{ name: "big.pdf", mimeType: "application/pdf", data: "Yg==", bytes: 25 * 1024 * 1024 + 1 },
		], 25 * 1024 * 1024);

		expect(result.attachments.map((item) => item.name)).toEqual(["small.pdf"]);
		expect(result.error).toBe("big.pdf must be under 25 MB.");
	});

	it("rejects SVG files before they reach the daemon", () => {
		const result = appendSpawnAttachments([], [
			{ name: "diagram.svg", mimeType: "image/svg+xml", data: "PHN2Zy8+", bytes: 6 },
		]);

		expect(result.attachments).toEqual([]);
		expect(result.error).toBe("diagram.svg is not a supported attachment type.");
	});
});

describe("readSpawnAttachments", () => {
	it("frees capacity when an earlier tile is removed during another read", async () => {
		const existing = { name: "brief.txt", mimeType: "text/plain", data: "YQ==", bytes: 20 * 1024 * 1024 };
		const file = (name: string) => ({ name, mimeType: "video/quicktime", bytes: 40 * 1024 * 1024, readData: async () => "Yg==" });
		const first = file("A.mov");
		let removed = false;
		const second = { ...file("B.mov"), readData: async () => {
			removed = true;
			return "Yg==";
		} };
		const result = await readSpawnAttachments([existing], [first, second, file("C.mov")], undefined,
			(item) => !removed || item !== first);

		expect(result.error).toBeUndefined();
		expect(result.attachments.map((item) => item.name)).toEqual(["brief.txt", "B.mov", "C.mov"]);
	});

	it("refuses a file over the limit without reading it", async () => {
		const readData = vi.fn(async () => "YQ==");
		const result = await readSpawnAttachments([], [{ name: "video.mov", mimeType: "video/quicktime", bytes: 2 * 1024 * 1024, readData }], 1024 * 1024);
		expect(readData).not.toHaveBeenCalled();
		expect(result.attachments).toEqual([]);
		expect(result.error).toBe("video.mov must be under 1 MB.");
	});

	it("retains encoded data for a file reported at 11 MiB", async () => {
		const readData = vi.fn(async () => "YQ==");
		const result = await readSpawnAttachments([], [
			{ name: "video.mov", mimeType: "video/quicktime", bytes: 11 * 1024 * 1024, readData },
		]);

		expect(readData).toHaveBeenCalledOnce();
		expect(result.error).toBeUndefined();
		expect(result.attachments.map(({ mimeType, data }) => ({ mimeType, data }))).toEqual([
			{ mimeType: "video/quicktime", data: "YQ==" },
		]);
	});

	it("rejects files before reading when size, total, or count is invalid", async () => {
		const readData = vi.fn(async () => "YQ==");
		const existing = [
			{ name: "first.mov", mimeType: "video/quicktime", data: "YQ==", bytes: 50 * 1024 * 1024 },
			{ name: "second.mov", mimeType: "video/quicktime", data: "YQ==", bytes: 50 * 1024 * 1024 },
		];
		const result = await readSpawnAttachments(existing, [
			{ name: "empty.mov", mimeType: "video/quicktime", bytes: 0, readData },
			{ name: "unknown.mov", mimeType: "video/quicktime", readData },
			{ name: "huge.mov", mimeType: "video/quicktime", bytes: 50 * 1024 * 1024 + 1, readData },
			{ name: "extra.mov", mimeType: "video/quicktime", bytes: 1, readData },
		]);

		expect(readData).not.toHaveBeenCalled();
		expect(result.attachments).toEqual(existing);
		expect(result.error).toBe("empty.mov is empty.");

		const full = await readSpawnAttachments(Array(8).fill(existing[0]), [
			{ name: "ninth.mov", mimeType: "video/quicktime", bytes: 1, readData },
		]);
		expect(full.error).toBe("You can attach up to 8 files.");
		expect(readData).not.toHaveBeenCalled();

		const emptyRead = await readSpawnAttachments([], [
			{ name: "missing.mov", mimeType: "video/quicktime", bytes: 1, readData: async () => "" },
		]);
		expect(emptyRead.attachments).toEqual([]);
		expect(emptyRead.error).toBe("missing.mov is empty.");
	});
});

describe("spawnAttachmentPreview", () => {
	it("keeps the picked file for images and previews only those", async () => {
		const readData = vi.fn(async () => "YQ==");
		const result = await readSpawnAttachments([], [
			{ name: "photo.jpg", mimeType: "image/jpeg", bytes: 3, previewUri: "file:///photo.jpg", readData },
			{ name: "notes.pdf", mimeType: "application/pdf", bytes: 3, previewUri: "file:///notes.pdf", readData },
			{ name: "plain.png", mimeType: "image/png", bytes: 3, readData },
		]);

		expect(result.attachments.map(spawnAttachmentPreview)).toEqual(["file:///photo.jpg", undefined, undefined]);
	});
});

// The first bytes of each format, base64-encoded.
const JPEG = "/9j/4AAQSkZJRgAB";
const PNG = "iVBORw0KGgoAAAANSUhEUg==";

describe("photoPickerAttachment", () => {
	it("labels an Android WebP pick exported as JPEG by its bytes and exported size", async () => {
		// Android's picker compresses non-PNG images to JPEG at quality < 1 but
		// reports the source's type and size.
		const asset = { uri: "file:///cache/ImagePicker/a.webp", fileName: "sunset.webp", mimeType: "image/webp", fileSize: 900_000 };
		const picked = photoPickerAttachment(asset, 0, { size: 1234, base64: async () => JPEG });
		expect(picked.bytes).toBe(1234);

		const result = await readSpawnAttachments([], [picked]);
		expect(result.error).toBeUndefined();
		expect(result.attachments.map(({ mimeType, bytes }) => ({ mimeType, bytes }))).toEqual([{ mimeType: "image/jpeg", bytes: 1234 }]);
	});

	it("keeps a PNG a PNG, and keeps the declared type when the bytes are unrecognised", async () => {
		const png = photoPickerAttachment({ uri: "file:///a.png", mimeType: "image/png" }, 0, { size: 10, base64: async () => PNG });
		const odd = photoPickerAttachment({ uri: "file:///b.jxl", mimeType: "image/jxl" }, 1, { size: 10, base64: async () => "aGVsbG8gd29ybGQ=" });
		const result = await readSpawnAttachments([], [png, odd]);
		expect(result.attachments.map((item) => item.mimeType)).toEqual(["image/png", "image/jxl"]);
		expect(odd.name).toBe("photo-2.jxl");
	});
});

describe("pastedSpawnAttachments", () => {
	it("drops a removed paste error without renumbering the remaining tiles", () => {
		const sources = [{ uri: "a" }, { uri: "b" }, { uri: "c" }];
		const ready = [{ uri: "a" }, { uri: "b", base64: "YQ==" }, { uri: "c" }];
		const result = pastedSpawnAttachments(ready, 0, sources, (source) => source !== sources[0]);
		expect(result.error).toBe("Could not read pasted-image-3.png.");
		expect(result.picks).toHaveLength(1);
		expect(trayFileKey(result.picks[0])).toBe(trayFileKey(sources[1]));
	});

	// 1x1 PNG.
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

	it("names pasted images after what is attached, typed by their bytes, with a thumbnail", async () => {
		const { picks: [first, second], error } = pastedSpawnAttachments([
			{ uri: "paste-1", mimeType: "image/jpeg", fileSize: 70, base64: png },
			{ uri: "paste-2", mimeType: "image/png", base64: png },
		], 2);
		expect(error).toBeUndefined();
		expect(first).toMatchObject({ name: "pasted-image-3.png", mimeType: "image/png", bytes: 70, previewUri: `data:image/png;base64,${png}` });
		expect(second).toMatchObject({ name: "pasted-image-4.png", bytes: Math.floor(png.length * 0.75) });
		await expect(first!.readData()).resolves.toBe(png);
		expect(spawnAttachmentPreview(await readSpawnAttachments([], [first!]).then((result) => result.attachments[0]!))).toBe(`data:image/png;base64,${png}`);
	});

	it("reports an image native left out for size, keeping the rest", async () => {
		const { picks, error } = pastedSpawnAttachments([
			{ uri: "paste-1", mimeType: "image/png", fileSize: 12 * 1024 * 1024 },
			{ uri: "paste-2", mimeType: "image/png", base64: png },
		]);
		expect(picks.map((item) => item.name)).toEqual(["pasted-image-2.png"]);
		expect(error).toBe("pasted-image-1.png must be under 10 MB.");
	});

	// Native sends an image it could not read as { bytes: 0 } with no data,
	// which `pastedImageAssets` maps to no size and no body.
	it("reports an unreadable image as unread, not as empty", async () => {
		const { picks, error } = pastedSpawnAttachments([{ uri: "paste-1", mimeType: "image/jpeg", fileSize: undefined, base64: undefined }]);
		expect(picks).toEqual([]);
		expect(error).toBe("Could not read pasted-image-1.jpeg.");
	});

	it("goes through the task's attachment limit", async () => {
		const existing = Array.from({ length: 8 }, (_, index) => ({ name: `f${index}`, mimeType: "text/plain", data: "YQ==", bytes: 1 }));
		const result = await readSpawnAttachments(existing, pastedSpawnAttachments([{ uri: "paste-1", base64: png }], 8).picks);
		expect(result.attachments).toHaveLength(8);
		expect(result.error).toBe("You can attach up to 8 files.");
	});
});

describe("joinAttachmentErrors", () => {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

	// One attached, 9+ images on the clipboard: native sends 8 with
	// overflow "count", and the task fills up at 8 with the same sentence.
	it("says the attachment limit once when a cut paste also fills the task", async () => {
		const existing = [{ name: "brief.txt", mimeType: "text/plain", data: "YQ==", bytes: 1 }];
		const pasted = pastedSpawnAttachments(Array.from({ length: 8 }, (_, index) => ({ uri: `paste-${index}`, base64: png })), 1);
		const result = await readSpawnAttachments(existing, pasted.picks);
		expect(result.attachments).toHaveLength(8);
		const skipped = "You can attach up to 8 files.";
		expect(joinAttachmentErrors(result.error, joinAttachmentErrors(pasted.error, skipped))).toBe("You can attach up to 8 files.");
	});

	it("keeps distinct parts in order and drops empty ones", () => {
		expect(joinAttachmentErrors(undefined, "Could not read pasted-image-1.png.", "", "Pasted images must total under 25 MB.")).toBe("Could not read pasted-image-1.png. Pasted images must total under 25 MB.");
		expect(joinAttachmentErrors(undefined, "")).toBeUndefined();
	});
});

it("offers all previews before reading and skips removed files without changing surviving keys", async () => {
	let finish!: (value: string) => void;
	const held = new Promise<string>((resolve) => { finish = resolve; });
	const files = ["a", "b", "c"].map((name) => ({
		name, mimeType: "image/png", previewUri: `file:///${name}`, bytes: 4,
		readData: vi.fn(async () => name === "a" ? held : "AAAA"),
	}));
	const pending = pendingSpawnItems(files);
	expect(pending.map((item) => item.previewUri)).toEqual(["file:///a", "file:///b", "file:///c"]);
	const removed = new Set<string>();
	const result = readSpawnAttachments([], files, undefined, (file) => !removed.has(file.name));
	removed.add("a");
	removed.add("b");
	finish("AAAA");
	const { attachments } = await result;
	expect(files[1].readData).not.toHaveBeenCalled();
	expect(attachments.map((file) => trayFileKey(file))).toEqual([pending[2].key]);
});

it("keeps inadmissible picker outputs out of the pending image renderer", () => {
	const file = { name: "x", bytes: 42, mimeType: "image/png", previewUri: "file:///cache/x.png", readData: async () => "AA==" };
	expect(pendingSpawnItems([file], 41)[0].previewUri).toBeUndefined();
	expect(pendingSpawnItems([file], 42)[0].previewUri).toBe(file.previewUri);
	const held = { name: "held", bytes: 50 * 1024 * 1024, mimeType: "video/mp4", data: "" };
	expect(pendingSpawnItems([file], 42, [held, held])[0].previewUri).toBeUndefined();
	expect(pendingSpawnItems([file], 42, Array(8).fill({ ...held, bytes: 1 }))[0].previewUri).toBeUndefined();
});

it("reports the first remaining file error after removing an earlier failure", async () => {
	const first = { name: "first", bytes: 0, mimeType: "text/plain", readData: async () => "" };
	let removed = false;
	const second = { ...first, name: "second", bytes: 1, readData: async () => { removed = true; return ""; } };
	const result = await readSpawnAttachments([], [first, second], undefined, (item) => item !== first || !removed);
	expect(result.error).toBe("second is empty.");
});

it("keeps valid neighbors of an indexed Android staging overflow", async () => {
	const files = ["a", "", "c"].map((uri, index) => photoPickerAttachment(
		{ uri, fileName: uri || "large", fileSize: uri ? 1 : 50 * 1024 * 1024 + 1 },
		index, uri ? { size: 1, base64: async () => "AA==" } : null,
	));
	const result = await readSpawnAttachments([], files);
	expect(result.attachments.map(item => item.name)).toEqual(["a", "c"]);
	expect(result.error).toBe("large must be under 50 MB.");
});

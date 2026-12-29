// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedSharePayload } from "expo-sharing";

const sharing = vi.hoisted(() => ({
	payloads: [] as ResolvedSharePayload[],
	shuffleKeys: false,
	reads: 0,
	clear: vi.fn(),
	resolve: vi.fn(),
}));
vi.mock("expo-sharing", () => ({
	getSharedPayloads: () => {
		const flip = sharing.shuffleKeys && sharing.reads++ % 2 === 1;
		return flip ? sharing.payloads.map((payload) => Object.fromEntries(Object.entries(payload).reverse())) : sharing.payloads;
	},
	getResolvedSharedPayloadsAsync: sharing.resolve,
	clearSharedPayloads: sharing.clear,
}));
const files = vi.hoisted(() => ({ stored: [] as string[], deleted: [] as string[], copy: vi.fn() }));
const platform = vi.hoisted(() => ({ OS: "ios" }));
vi.mock("react-native", () => ({ Platform: platform }));
vi.mock("expo-application", () => ({ applicationId: "com.example.ao" }));
vi.mock("expo-file-system", () => {
	class File {
		uri: string;
		constructor(...parts: Array<string | { uri: string }>) {
			this.uri = parts.map((part) => typeof part === "string" ? part : part.uri).join("/");
		}
		get name() { return this.uri.split("/").pop() ?? ""; }
		get size() { return this.name === "huge.png" ? 51 * 1024 * 1024 : 3; }
		get exists() { return !files.deleted.includes(this.uri); }
		delete() { files.deleted.push(this.uri); }
		copy(destination: File) { return files.copy(destination.uri); }
		base64() { return Promise.resolve("AAAA"); }
	}
	class Directory {
		uri = "file:///cache/shared-into-task";
		exists = true;
		create() {}
		list() { return files.stored.map((name) => new File(this, name)); }
	}
	return { Directory, File, Paths: { cache: { uri: "file:///cache" } } };
});

import { carryShare, forgetPendingShares, forgetSharedFiles, keptAt, reachesIntoApp, shareGeneration, sharedTask, sweepSharedFiles, takeCarriedShare, takeIncomingShare, type SharedFile } from "./incomingShare";
import { isShareLink, onShareWaiting } from "./shareLink";

const image = (name: string | null, uri = `file:///share/${name}`): ResolvedSharePayload => ({
	value: uri, shareType: "image", mimeType: "image/png", contentUri: uri, contentType: "image", contentMimeType: "image/png", originalName: name, contentSize: 1200,
});
const text = (value: string, shareType: "text" | "url" = "text"): ResolvedSharePayload => shareType === "url"
	? { value, shareType, mimeType: "text/plain", contentUri: value, contentType: "website", contentMimeType: null, originalName: null, contentSize: null }
	: { value, shareType, mimeType: "text/plain", contentUri: null, contentType: "text", contentMimeType: null, originalName: null, contentSize: null };
const kept = async (_payload: ResolvedSharePayload, name: string, mimeType: string): Promise<SharedFile> => ({ name, mimeType, bytes: 1200, uri: `file:///kept/${name}`, read: async () => "AAAA" });

describe("sharedTask", () => {
	it("puts shared text and links in the prompt and attaches the files", async () => {
		const task = await sharedTask([text("Why does this crash?"), image("Screenshot.png"), text("https://example.com/a", "url"), text("Why does this crash?")], kept);
		expect(task.text).toBe("Why does this crash?\n\nhttps://example.com/a");
		expect(task.files).toHaveLength(1);
		expect(task.files[0]).toMatchObject({ name: "Screenshot.png", mimeType: "image/png", bytes: 1200, previewUri: "file:///kept/Screenshot.png" });
		await expect(task.files[0]?.readData()).resolves.toBe("AAAA");
	});

	it("names an unnamed file from its type and treats a file link as a file", async () => {
		const task = await sharedTask([image(null, "file:///share/x"), { ...text("file:///share/notes.txt", "url"), contentUri: "file:///share/notes.txt", contentMimeType: "text/plain", originalName: "notes.txt" }], kept);
		expect(task.text).toBe("");
		expect(task.files.map((file) => file.name)).toEqual(["shared-1.png", "notes.txt"]);
	});

	it("attaches a text file Android shared as text, keeping typed text in the prompt", async () => {
		const csv: ResolvedSharePayload = { value: "content://provider/report.csv", shareType: "text", mimeType: "text/csv", contentUri: "file:///cache/share/report.csv", contentType: "text", contentMimeType: "text/csv", originalName: "report.csv", contentSize: 0 };
		const task = await sharedTask([csv, text("see attached")], kept);
		expect(task.text).toBe("see attached");
		expect(task.files.map((file) => file.name)).toEqual(["report.csv"]);
	});

	it("leaves a file it could not keep unreadable rather than dropping it silently", async () => {
		const task = await sharedTask([image("big.mov")], async (_payload, name, mimeType) => ({ name, mimeType, bytes: 80 * 1024 * 1024 }));
		expect(task.files[0]?.bytes).toBe(80 * 1024 * 1024);
		await expect(task.files[0]?.readData()).rejects.toThrow("Could not read big.mov.");
	});
});

describe("takeIncomingShare", () => {
	beforeEach(() => {
		sharing.payloads = [];
		sharing.clear.mockClear();
		sharing.resolve.mockReset();
		files.copy.mockReset();
		platform.OS = "ios";
		sharing.shuffleKeys = false;
	});

	it("offers only foreign local raster previews before Android resolves the share", async () => {
		platform.OS = "android";
		sharing.payloads = [
			image("a", "content://photos/a"), image("b", "content://0@com.example.ao.files/b"),
			image("c", "https://example.invalid/c"), { ...image("d", "content://photos/d"), mimeType: "image/svg+xml" },
		];
		let finish!: () => void;
		sharing.resolve.mockImplementation(() => new Promise((resolve) => { finish = () => resolve([]); }));
		const preview = vi.fn();
		const task = takeIncomingShare(preview);
		expect(preview).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ previewUri: "content://photos/a" })]);
		expect(sharing.clear).not.toHaveBeenCalled();
		finish();
		await task;
	});

	it("does not offer an oversized iOS source for early rendering", async () => {
		platform.OS = "ios";
		sharing.payloads = [image("huge.png")];
		const preview = vi.fn();
		await takeIncomingShare(preview);
		expect(preview).not.toHaveBeenCalled();
	});

	it("takes a share once when iOS returns its fields in another order", async () => {
		const waiting = vi.fn();
		const stop = onShareWaiting(waiting);
		sharing.payloads = [image("Photo.png")];
		sharing.shuffleKeys = true;
		const share = await takeIncomingShare();
		stop();
		expect(share?.files).toHaveLength(1);
		expect(sharing.clear).toHaveBeenCalledTimes(1);
		expect(waiting).not.toHaveBeenCalled();
	});

	it("reads nothing when nothing was shared", async () => {
		await expect(takeIncomingShare()).resolves.toBeNull();
		expect(sharing.resolve).not.toHaveBeenCalled();
	});

	it("discards a late copy after account cleanup without opening the next file", async () => {
		const gate = Promise.withResolvers<void>();
		sharing.payloads = [image("first.png"), image("second.png")];
		files.copy.mockReturnValueOnce(gate.promise);
		const read = takeIncomingShare();
		expect(sharing.clear).not.toHaveBeenCalled();
		forgetPendingShares();
		gate.resolve();
		await expect(read).resolves.toBeNull();
		expect(files.copy).toHaveBeenCalledOnce();
		expect(files.deleted).toContain(files.copy.mock.calls[0][0]);
		expect(sharing.clear).toHaveBeenCalledOnce();
	});

	it("removes a partial copy without losing the next shared file", async () => {
		sharing.payloads = [image("bad.png"), image("good.png")];
		files.copy.mockImplementationOnce(() => { throw new Error("disk full"); });
		const share = await takeIncomingShare();
		expect(files.deleted).toContain(files.copy.mock.calls[0][0]);
		await expect(share?.files[0]?.readData()).rejects.toThrow("Could not read bad.png.");
		await expect(share?.files[1]?.readData()).resolves.toBe("AAAA");
	});

	it("copies the files out and clears the share, so it is taken once", async () => {
		sharing.payloads = [image("Screenshot.png")];
		sharing.resolve.mockResolvedValue(sharing.payloads);
		const share = await takeIncomingShare();
		expect(share?.files[0]?.previewUri).toMatch(/^file:\/\/\/cache\/shared-into-task\/\d+-\d+-Screenshot\.png$/);
		expect(sharing.clear).toHaveBeenCalledTimes(1);
	});

	it("takes shared text and links as written, without fetching the links", async () => {
		sharing.payloads = [
			{ value: "https://example.com/magic?token=1", shareType: "url", mimeType: "text/plain" } as ResolvedSharePayload,
			{ value: "sign in with this", shareType: "text", mimeType: "text/plain" } as ResolvedSharePayload,
		];
		await expect(takeIncomingShare()).resolves.toEqual({ text: "https://example.com/magic?token=1\n\nsign in with this", files: [] });
		expect(sharing.resolve).not.toHaveBeenCalled();
		expect(sharing.clear).toHaveBeenCalledTimes(1);
	});

	it("keeps the files shared with a link that can't be fetched", async () => {
		sharing.payloads = [
			{ value: "https://example.com/down", shareType: "url", mimeType: "text/plain" } as ResolvedSharePayload,
			{ value: "file:///group/Screenshot.png", shareType: "image", mimeType: "image/png" } as ResolvedSharePayload,
		];
		sharing.resolve.mockRejectedValue(new Error("Failed to resolve shared data"));
		const share = await takeIncomingShare();
		expect(share?.text).toBe("https://example.com/down");
		expect(share?.files.map((file) => file.mimeType)).toEqual(["image/png"]);
		await expect(share?.files[0]?.readData()).resolves.toBe("AAAA");
	});

	it("never fetches a link shared with a file on iOS, and names the file from its stored path", async () => {
		sharing.payloads = [
			{ value: "https://example.com/magic?token=1", shareType: "url", mimeType: "text/plain" } as ResolvedSharePayload,
			{ value: "file:///group/Library/Caches/expo-sharing/0A1B/My%20Screenshot.png", shareType: "image", mimeType: "image/png" } as ResolvedSharePayload,
		];
		const share = await takeIncomingShare();
		expect(sharing.resolve).not.toHaveBeenCalled();
		expect(share?.text).toBe("https://example.com/magic?token=1");
		expect(share?.files.map((file) => file.name)).toEqual(["My Screenshot.png"]);
	});

	it("drops what points back into the app on Android, and reads nothing if that was all", async () => {
		platform.OS = "android";
		try {
			const own = { value: "file:///data/user/0/com.example.ao/files/secrets.json", shareType: "file", mimeType: "application/json" } as ResolvedSharePayload;
			const photo = { ...image("Photo.png", "content://media/external/images/1"), contentUri: "file:///cache/share/Photo.png" };
			sharing.payloads = [own, photo];
			sharing.resolve.mockResolvedValue([{ ...own, contentUri: "file:///cache/share/secrets.json", originalName: "secrets.json" }, photo]);
			const share = await takeIncomingShare();
			expect(share?.files.map((file) => file.name)).toEqual(["Photo.png"]);

			sharing.payloads = [own];
			sharing.resolve.mockClear();
			await expect(takeIncomingShare()).resolves.toBeNull();
			expect(sharing.resolve).not.toHaveBeenCalled();
		} finally {
			platform.OS = "ios";
		}
	});

	it("discards a late Android provider read when accounts change", async () => {
		platform.OS = "android";
		sharing.payloads = [image("a.png")];
		sharing.resolve.mockResolvedValue(sharing.payloads);
		const read = takeIncomingShare();
		forgetPendingShares();
		await expect(read).resolves.toBeNull();
		expect(sharing.clear).toHaveBeenCalledTimes(1);
	});

	it("leaves a share that arrived during the read for the next one, and says one is waiting", async () => {
		platform.OS = "android";
		const waiting = vi.fn();
		const stop = onShareWaiting(waiting);
		sharing.payloads = [image("first.png", "content://media/1")];
		sharing.resolve.mockImplementation(async () => {
			const first = sharing.payloads;
			sharing.payloads = [image("second.png")];
			return first;
		});
		const share = await takeIncomingShare();
		expect(share?.files.map((file) => file.name)).toEqual(["first.png"]);
		expect(sharing.clear).not.toHaveBeenCalled();
		expect(waiting).toHaveBeenCalledTimes(1);
		stop();
		platform.OS = "ios";
	});
});

it("carries shares read after their sheet closed to the next sheet, once", () => {
	carryShare({ text: "one", files: [] });
	carryShare({ text: "two", files: [] });
	expect(takeCarriedShare()).toEqual({ text: "one\n\ntwo", files: [] });
	expect(takeCarriedShare()).toBeNull();
});

it("dates a kept file by when it was copied, not the source's modification time", () => {
	expect(keptAt({ name: "1765400000000-0-Screenshot.png", modificationTime: 1000 })).toBe(1765400000000);
	expect(keptAt({ name: "stray.png", modificationTime: 1000 })).toBe(1000);
});

it("recognises the link a share opens the app with", () => {
	for (const path of ["aomobile://expo-sharing", "ao-app://expo-sharing", "aomobile:///expo-sharing", "/expo-sharing", "aoshare://expo-sharing?x=1"]) expect(isShareLink(path)).toBe(true);
	for (const path of ["aomobile://expo-sharing-extra", "aomobile://session/expo-sharing", "aomobile://share/abc", "https://expo-sharing", "http://expo-sharing/"]) expect(isShareLink(path)).toBe(false);
});

describe("handing a share on", () => {
	it("gives the handed share to a New task page once, apart from the system's share", async () => {
		const { handOnShare, takeHandedShare } = await import("./incomingShare");
		const held = { text: "look", files: [] };
		handOnShare(held, shareGeneration());
		sharing.payloads = [];
		await expect(takeIncomingShare()).resolves.toBeNull();
		expect(takeHandedShare()).toBe(held);
		expect(takeHandedShare()).toBeNull();
	});

	it("tells an open New task page, and joins shares handed on before it takes them", async () => {
		const { handOnShare, onShareHanded, takeHandedShare } = await import("./incomingShare");
		const told = vi.fn();
		const stop = onShareHanded(told);
		handOnShare({ text: "one", files: [] }, shareGeneration());
		handOnShare({ text: "two", files: [] }, shareGeneration());
		expect(told).toHaveBeenCalledTimes(2);
		expect(takeHandedShare()).toEqual({ text: "one\n\ntwo", files: [] });
		stop();
		handOnShare({ text: "three", files: [] }, shareGeneration());
		expect(told).toHaveBeenCalledTimes(2);
		takeHandedShare();
	});
});

describe("share claims", () => {
	it("keeps the sheet and New task pages apart, and releases each once", async () => {
		const { holdNewTaskPage, newTaskPageOpen, shareSheetOpen, takeSharesHere } = await import("./shareLink");
		const release = holdNewTaskPage();
		expect(newTaskPageOpen()).toBe(true);
		expect(shareSheetOpen()).toBe(false);
		release();
		release();
		expect(newTaskPageOpen()).toBe(false);
		const releaseSheet = takeSharesHere();
		expect(shareSheetOpen()).toBe(true);
		releaseSheet();
		expect(shareSheetOpen()).toBe(false);
	});
});

describe("reachesIntoApp", () => {
	const app = "com.example.ao";
	it("refuses our own files and providers", () => {
		for (const uri of [
			"file:///data/user/0/com.example.ao/shared_prefs/auth.xml",
			"file:///data/data/com.example.ao/databases/ao.db",
			"file:///storage/emulated/0/../../../data/user/0/com.example.ao/files/x",
			"file:///proc/self/root/data/user/0/com.example.ao/files/x",
			"file:///storage%2F..%2F..%2Fdata/user/0/com.example.ao/files/x",
			"content://com.example.ao.SharingFileProvider/files/x",
			"content://10@com.example.ao.FileSystemFileProvider/cache/x",
			"CONTENT://COM.EXAMPLE.AO/x",
			"content://com%2eexample%2eao.FileSystemFileProvider/cache/x",
			"content://x%40com.example.ao.provider/x",
			"content://com.example.ao%zz/x",
		]) expect(reachesIntoApp(uri, app), uri).toBe(true);
	});
	it("takes shared storage and other apps' providers", () => {
		for (const uri of [
			"file:///storage/emulated/0/Download/report.pdf",
			"file:///sdcard/DCIM/photo.jpg",
			"content://media/external/images/media/12",
			"content://10@media/external/images/media/12",
			"content://com.example.aothers.provider/x",
			"https://example.com/a",
			"plain text",
		]) expect(reachesIntoApp(uri, app), uri).toBe(false);
	});
});

describe("kept copies", () => {
	beforeEach(() => {
		files.stored = [];
		files.deleted = [];
	});
	it("deletes the copies of a sent or dropped share, and leaves other files alone", () => {
		forgetSharedFiles([{ previewUri: "file:///cache/shared-into-task/1-0-a.png" }, { previewUri: "file:///cache/ImagePicker/b.jpg" }, {}]);
		expect(files.deleted).toEqual(["file:///cache/shared-into-task/1-0-a.png"]);
	});
	it("sweeps the copies an earlier run left, not this run's", () => {
		const now = Date.now();
		files.stored = ["1000-0-old.png", `${now + 1000}-1-new.png`];
		sweepSharedFiles();
		expect(files.deleted).toEqual(["file:///cache/shared-into-task/1000-0-old.png"]);
	});
});

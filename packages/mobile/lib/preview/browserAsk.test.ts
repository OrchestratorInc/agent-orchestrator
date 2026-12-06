import { describe, expect, it, vi } from "vitest";
import type { BrowserDialog } from "../browserTransport";

vi.mock("react-native", () => ({ Platform: { OS: "ios" }, Share: { share: vi.fn() } }));
import { answerAuth, answerDialog, answerSelect, askTitle, DOWNLOAD_STALL_MS, downloadLabel, pickFiles, pickerFor, saveDownload, type DownloadWatch } from "./browserAsk";

const select: Extract<BrowserDialog, { kind: "select" }> = {
	kind: "select", id: "s1", ctx: "S:1", selected: 1,
	options: [{ label: "Red" }, { label: "Green", disabled: true }, { label: "Blue" }],
};

describe("answers", () => {
	it("answers a page dialog, with the prompt's text", () => {
		expect(answerDialog(true)).toEqual({ type: "dialog", payload: { accept: true } });
		expect(answerDialog(false)).toEqual({ type: "dialog", payload: { accept: false } });
		expect(answerDialog(true, "Ada")).toEqual({ type: "dialog", payload: { accept: true, promptText: "Ada" } });
	});

	it("answers a sign-in, or cancels it", () => {
		const auth = { kind: "auth", origin: "https://a.example", failed: false } as const;
		expect(answerAuth(auth, { username: "ada", password: "pw" })).toEqual({ type: "auth", payload: { origin: "https://a.example", username: "ada", password: "pw" } });
		expect(answerAuth(auth, null)).toEqual({ type: "auth", payload: { origin: "https://a.example", cancel: true } });
	});

	it("answers a select with the option picked, never a disabled or missing one", () => {
		expect(answerSelect(select, 2)).toEqual({ type: "select", payload: { id: "s1", index: 2, ctx: "S:1" } });
		expect(answerSelect(select, 1)).toBeNull();
		expect(answerSelect(select, 7)).toBeNull();
		expect(answerSelect(select, -1)).toBeNull();
	});

	it("titles each ask in the page's words, as plain text", () => {
		expect(askTitle({ kind: "beforeunload", message: "" })).toBe("Leave this page?");
		expect(askTitle({ kind: "auth", origin: "https://intranet.example", failed: false })).toBe("Sign in to intranet.example");
		expect(askTitle({ kind: "auth", origin: "not a url", failed: true })).toBe("Sign in to not a url");
		expect(askTitle({ kind: "filechooser", multiple: true, accept: "", folder: false })).toBe("The page asks for files");
	});

	it("labels a download with its size", () => {
		expect(downloadLabel({ id: "1", name: "a.pdf", size: 2_500_000 })).toBe("a.pdf · 2.4 MB");
		expect(downloadLabel({ id: "1", name: "b.txt", size: 900 })).toBe("b.txt · 900 B");
		expect(downloadLabel({ id: "1", name: "c", size: 0 })).toBe("c");
	});
});

describe("file pickers", () => {
	it("offers Photos only for an input that takes images or video", () => {
		expect(pickerFor("")).toEqual({ photos: true, mediaTypes: ["images", "videos"], documentTypes: "*/*" });
		expect(pickerFor("image/*")).toEqual({ photos: true, mediaTypes: ["images"], documentTypes: ["image/*"] });
		expect(pickerFor("image/png,.jpg")).toEqual({ photos: true, mediaTypes: ["images"], documentTypes: ["image/png", "image/jpeg"] });
		// Anything goes, or a type the phone can't name: never a filter that hides a file the page takes.
		expect(pickerFor("*/*")).toEqual({ photos: true, mediaTypes: ["images", "videos"], documentTypes: "*/*" });
		expect(pickerFor(".pdf,.xlsm")).toEqual({ photos: true, mediaTypes: ["images", "videos"], documentTypes: "*/*" });
		expect(pickerFor("application/pdf")).toEqual({ photos: false, mediaTypes: [], documentTypes: ["application/pdf"] });
		expect(pickerFor(".csv, text/plain")).toEqual({ photos: false, mediaTypes: [], documentTypes: ["text/csv", "text/plain"] });
		expect(pickerFor("video/mp4")).toEqual({ photos: true, mediaTypes: ["videos"], documentTypes: ["video/mp4"] });
	});

	it("picks from Photos, one or several as the input takes", async () => {
		const launchImageLibraryAsync = vi.fn(async () => ({ canceled: false, assets: [{ uri: "file:///p.heic", fileName: "p.heic", mimeType: "image/heic" }, { uri: "file:///q.jpg", fileName: null, mimeType: undefined }] }));
		const files = await pickFiles("photos", { kind: "filechooser", multiple: true, accept: "image/*", folder: false }, { launchImageLibraryAsync, getDocumentAsync: vi.fn() });
		expect(launchImageLibraryAsync).toHaveBeenCalledWith(expect.objectContaining({ mediaTypes: ["images"], allowsMultipleSelection: true }));
		expect(files).toEqual([{ uri: "file:///p.heic", name: "p.heic", type: "image/heic" }, { uri: "file:///q.jpg", name: "q.jpg" }]);
	});

	it("picks from Files, and returns nothing when cancelled", async () => {
		const getDocumentAsync = vi.fn(async () => ({ canceled: true, assets: null }));
		const files = await pickFiles("files", { kind: "filechooser", multiple: false, accept: ".pdf", folder: false }, { launchImageLibraryAsync: vi.fn(), getDocumentAsync });
		expect(getDocumentAsync).toHaveBeenCalledWith({ multiple: false, copyToCacheDirectory: true, type: ["application/pdf"] });
		expect(files).toEqual([]);
	});
});

describe("saving a download", () => {
	it("fetches it with the sign-in, then hands it to the phone", async () => {
		const download = vi.fn(async () => ({ uri: "file:///cache/a.pdf", size: 1 }));
		const keep = vi.fn(async () => undefined);
		await saveDownload({ id: "g1", name: "a.pdf", size: 1 }, async () => ({ url: "https://x/download/g1", headers: { Authorization: "Bearer t" } }), { download, keep });
		expect(download).toHaveBeenCalledWith("https://x/download/g1", { Authorization: "Bearer t" }, "a.pdf", expect.any(String), expect.objectContaining({ signal: expect.anything() }));
		expect(keep).toHaveBeenCalledWith("file:///cache/a.pdf", "a.pdf");
	});

	// The host lists a download only once complete, with its final size: zero
	// is an empty file, not an unknown size.
	it("saves an empty download, and refuses a fetch that isn't the host's size", async () => {
		const keep = vi.fn(async () => undefined);
		await saveDownload({ id: "e0", name: "empty.txt", size: 0 }, async () => ({ url: "u", headers: {} }), { download: vi.fn(async () => ({ uri: "file:///c/e", size: 0 })), keep });
		expect(keep).toHaveBeenCalledWith("file:///c/e", "empty.txt");
		await expect(saveDownload({ id: "e1", name: "x", size: 0 }, async () => ({ url: "u", headers: {} }), { download: vi.fn(async () => ({ uri: "file:///c/x", size: 5 })), keep })).rejects.toThrow(/incomplete/);
	});

	it("never saves a dot-only name as the folder above", async () => {
		const download = vi.fn(async () => ({ uri: "file:///cache/x", size: 1 }));
		await saveDownload({ id: "g9", name: " .. ", size: 1 }, async () => ({ url: "u", headers: {} }), { download, keep: vi.fn(async () => undefined) });
		expect(download).toHaveBeenCalledWith("u", {}, "download", expect.any(String), expect.anything());
	});

	it("never saves under a name that leaves the folder", async () => {
		const download = vi.fn(async () => ({ uri: "file:///cache/x", size: 1 }));
		await saveDownload({ id: "g1", name: "../../etc/passwd", size: 1 }, async () => ({ url: "u", headers: {} }), { download, keep: vi.fn(async () => undefined) });
		expect(download).toHaveBeenCalledWith("u", {}, "passwd", expect.any(String), expect.anything());
	});

	// Found live on Android: a second Save of a 100 MB download, tapped while
	// the first was still fetching, emptied the cache file the first then
	// copied, and the person got a 0-byte file.
	it("refuses a second save of a download still being saved", async () => {
		let finish!: () => void;
		const download = vi.fn(() => new Promise<{ uri: string; size: number }>((resolve) => { finish = () => resolve({ uri: "file:///cache/a", size: 3 }); }));
		const keep = vi.fn(async () => undefined);
		const saver = { download, keep, discard: vi.fn() };
		const first = saveDownload({ id: "g1", name: "a", size: 3 }, async () => ({ url: "u", headers: {} }), saver);
		await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
		await expect(saveDownload({ id: "g1", name: "a", size: 3 }, async () => ({ url: "u", headers: {} }), saver)).rejects.toThrow(/already/i);
		expect(download).toHaveBeenCalledTimes(1);
		finish();
		await first;
		expect(keep).toHaveBeenCalledTimes(1);
		// Done: it can be saved again.
		await saveDownload({ id: "g1", name: "a", size: 3 }, async () => ({ url: "u", headers: {} }), { ...saver, download: vi.fn(async () => ({ uri: "file:///cache/a", size: 3 })) });
	});

	it("fetches each save into a cache folder of its own", async () => {
		const download = vi.fn(async () => ({ uri: "file:///cache/a", size: 1 }));
		const saver = { download, keep: vi.fn(async () => undefined), discard: vi.fn() };
		await Promise.all([
			saveDownload({ id: "g1", name: "a", size: 1 }, async () => ({ url: "u1", headers: {} }), saver),
			saveDownload({ id: "g2", name: "a", size: 1 }, async () => ({ url: "u2", headers: {} }), saver),
		]);
		const folders = download.mock.calls.map((call) => (call as unknown[])[3]);
		expect(new Set(folders).size).toBe(2);
	});

	it("never hands over a fetch that came back empty or short, and says so", async () => {
		for (const size of [0, 2]) {
			const keep = vi.fn(async () => undefined);
			const discard = vi.fn();
			const saver = { download: vi.fn(async () => ({ uri: "file:///cache/a", size })), keep, discard };
			await expect(saveDownload({ id: `g${size}`, name: "a", size: 3 }, async () => ({ url: "u", headers: {} }), saver)).rejects.toThrow(/incomplete/i);
			expect(keep).not.toHaveBeenCalled();
			// The folder this save fetched into.
			expect(discard).toHaveBeenCalledWith((saver.download.mock.calls[0] as unknown[])[3]);
		}
	});

	// Found live on staging: a fetch that trickled, then stopped, held the save
	// open for 15+ minutes with no word to the person.
	it("gives up on a fetch that stops making progress, and says so", async () => {
		vi.useFakeTimers();
		try {
			const discard = vi.fn();
			const keep = vi.fn(async () => undefined);
			const download = vi.fn((_url: string, _headers: Record<string, string>, _name: string, _folder: string, watch: DownloadWatch) =>
				new Promise<{ uri: string; size: number }>((_, reject) => {
					watch.onProgress(100);
					watch.signal.addEventListener("abort", () => reject(new Error("AbortError")));
				}));
			const saved = saveDownload({ id: "s1", name: "big.bin", size: 1000 }, async () => ({ url: "u", headers: {} }), { download, keep, discard });
			const outcome = saved.then(() => "saved", (error: Error) => error.message);
			await vi.advanceTimersByTimeAsync(DOWNLOAD_STALL_MS - 1);
			expect(discard).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(await outcome).toBe("The download of big.bin stalled. Try again.");
			expect(keep).not.toHaveBeenCalled();
			expect(discard).toHaveBeenCalledWith(download.mock.calls[0]![3]);
			// Over, so it can be tried again.
			await saveDownload({ id: "s1", name: "big.bin", size: 3 }, async () => ({ url: "u", headers: {} }), { download: vi.fn(async () => ({ uri: "file:///c/b", size: 3 })), keep, discard });
			expect(keep).toHaveBeenCalledTimes(1);
		} finally { vi.useRealTimers(); }
	});

	it("keeps a slow fetch going while bytes still arrive", async () => {
		vi.useFakeTimers();
		try {
			const keep = vi.fn(async () => undefined);
			const download = vi.fn((_url: string, _headers: Record<string, string>, _name: string, _folder: string, watch: DownloadWatch) =>
				new Promise<{ uri: string; size: number }>((resolve) => {
					let sent = 0;
					const tick = setInterval(() => {
						watch.onProgress(sent += 10);
						if (sent >= 60) { clearInterval(tick); resolve({ uri: "file:///c/s", size: 60 }); }
					}, DOWNLOAD_STALL_MS / 2);
				}));
			const saved = saveDownload({ id: "s2", name: "slow.bin", size: 60 }, async () => ({ url: "u", headers: {} }), { download, keep, discard: vi.fn() });
			await vi.advanceTimersByTimeAsync(DOWNLOAD_STALL_MS * 4);
			await saved;
			expect(keep).toHaveBeenCalledWith("file:///c/s", "slow.bin");
		} finally { vi.useRealTimers(); }
	});

	it("removes a failed fetch's partial folder, and lets the download be saved again", async () => {
		const discard = vi.fn();
		const download = vi.fn(async () => { throw new Error("socket timeout"); });
		await expect(saveDownload({ id: "s3", name: "a", size: 3 }, async () => ({ url: "u", headers: {} }), { download, keep: vi.fn(async () => undefined), discard })).rejects.toThrow();
		expect(discard).toHaveBeenCalledWith((download.mock.calls[0] as unknown[])[3]);
		const again = vi.fn(async () => ({ uri: "file:///c/a", size: 3 }));
		await saveDownload({ id: "s3", name: "a", size: 3 }, async () => ({ url: "u", headers: {} }), { download: again, keep: vi.fn(async () => undefined), discard });
		expect(again).toHaveBeenCalledTimes(1);
	});
});

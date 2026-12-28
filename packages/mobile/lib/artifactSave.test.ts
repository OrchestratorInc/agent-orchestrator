import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	events: [] as string[],
	downloads: [] as Array<{ url: string; target: string; headers: Record<string, string> }>,
	downloadError: undefined as Error | undefined,
	downloadGate: undefined as Promise<void> | undefined,
	saves: [] as Array<{ uri: string; name: string }>,
	saveResult: true as boolean | Promise<boolean>,
	available: 64 * 1024 * 1024 * 1024,
	downloadedSize: 534,
}));

vi.mock("expo", () => ({
	requireOptionalNativeModule: (name: string) => name === "AOFileExport"
		? {
			saveAsync: async (uri: string, name: string) => {
				fake.events.push("save");
				fake.saves.push({ uri, name });
				return fake.saveResult;
			},
		}
		: null,
}));

vi.mock("expo-crypto", () => ({ digest: vi.fn(), CryptoDigestAlgorithm: { SHA256: "SHA-256" } }));

vi.mock("expo-file-system", () => {
	class Directory {
		uri: string;
		constructor(...parts: Array<string | { uri: string }>) {
			this.uri = parts.map((part) => typeof part === "string" ? part : part.uri).join("/");
		}
		get exists() {
			return true;
		}
		create() {
			fake.events.push(`create ${this.uri}`);
		}
		delete() {
			fake.events.push(`delete ${this.uri}`);
		}
	}
	class File {
		uri: string;
		name: string;
		size = fake.downloadedSize;
		constructor(directory: { uri: string }, name: string) {
			this.uri = `${directory.uri}/${name}`;
			this.name = name;
		}
		static async downloadFileAsync(url: string, destination: File, options: { headers: Record<string, string> }) {
			fake.events.push("download");
			await fake.downloadGate;
			if (fake.downloadError) throw fake.downloadError;
			fake.downloads.push({ url, target: destination.uri, headers: options.headers });
			return destination;
		}
	}
	return { Directory, File, Paths: { cache: { uri: "cache" }, get availableDiskSpace() { return fake.available; } } };
});

import type { ArtifactsBackend } from "./artifactsBackend";
import { HELD_WAIT_MS } from "./heldBackend";
import { ArtifactSaveBusyError, ArtifactSaveSpaceError, canSaveArtifacts, MAX_ARTIFACT_SAVE_BYTES, SAVE_SPACE_RESERVE_BYTES, saveArtifactToDevice, saveFileName, saveSpaceProblem, SLOW_DOWNLOAD_MS } from "./artifactSave";

const artifact = { path: "songs/ganesh-stuti-ukulele.html", name: "ganesh-stuti-ukulele.html", size: 534, updatedAt: "2026-12-07T13:05:00Z" };
const MB = 1024 * 1024;

function backend(overrides: Partial<ArtifactsBackend> = {}): ArtifactsBackend {
	return {
		streamSource: (_sessionId: string, path: string, version?: string) => ({ uri: `http://machine/files/${path}?v=${version}`, headers: { Authorization: "Bearer t" } }),
		...overrides,
	} as ArtifactsBackend;
}

beforeEach(() => {
	fake.events.length = 0;
	fake.downloads.length = 0;
	fake.saves.length = 0;
	fake.downloadError = undefined;
	fake.downloadGate = undefined;
	fake.saveResult = true;
	fake.available = 64 * 1024 * MB;
	fake.downloadedSize = 534;
});

describe("saveArtifactToDevice", () => {
	it("downloads the file under its own name, opens the save screen on it, then deletes the copy", async () => {
		await expect(saveArtifactToDevice(backend(), "ao-1", artifact)).resolves.toBe("saved");
		expect(canSaveArtifacts()).toBe(true);
		expect(fake.downloads).toEqual([{
			url: "http://machine/files/songs/ganesh-stuti-ukulele.html?v=2026-12-07T13:05:00Z",
			target: "cache/artifact-saves/ganesh-stuti-ukulele.html",
			headers: { Authorization: "Bearer t" },
		}]);
		expect(fake.saves).toEqual([{ uri: "cache/artifact-saves/ganesh-stuti-ukulele.html", name: "ganesh-stuti-ukulele.html" }]);
		// Leftovers go first, and the copy goes once the save screen closes.
		expect(fake.events).toEqual(["delete cache/artifact-saves", "create cache/artifact-saves", "download", "save", "delete cache/artifact-saves"]);
	});

	it("says a download is under way only once it is slow", async () => {
		vi.useFakeTimers();
		try {
			const quick = vi.fn();
			await saveArtifactToDevice(backend(), "ao-1", artifact, { onSlowDownload: quick });
			await vi.advanceTimersByTimeAsync(SLOW_DOWNLOAD_MS * 2);
			expect(quick).not.toHaveBeenCalled();

			let arrive!: () => void;
			fake.downloadGate = new Promise((resolve) => { arrive = resolve; });
			const slow = vi.fn();
			const saving = saveArtifactToDevice(backend(), "ao-1", artifact, { onSlowDownload: slow });
			await vi.advanceTimersByTimeAsync(SLOW_DOWNLOAD_MS - 1);
			expect(slow).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(slow).toHaveBeenCalledOnce();
			arrive();
			await expect(saving).resolves.toBe("saved");
		} finally {
			vi.useRealTimers();
		}
	});

	it("reports a cancelled save screen, and still deletes the copy", async () => {
		fake.saveResult = false;
		await expect(saveArtifactToDevice(backend(), "ao-1", artifact)).resolves.toBe("cancelled");
		expect(fake.events.at(-1)).toBe("delete cache/artifact-saves");
	});

	it("waits for the machine's connection to be verified before downloading", async () => {
		let verify!: () => void;
		const verified = new Promise<void>((resolve) => { verify = resolve; });
		const saving = saveArtifactToDevice(backend({ whenVerified: () => verified }), "ao-1", artifact);
		await Promise.resolve();
		expect(fake.events).not.toContain("download");
		verify();
		await expect(saving).resolves.toBe("saved");
	});

	it("builds the download's address after asking the size, once the connection is verified again", async () => {
		let live = true;
		let reconnect: (() => void) | undefined;
		const order: string[] = [];
		const saving = saveArtifactToDevice(backend({
			verified: () => live,
			// The connection drops while the size is asked, and the answer is lost with it.
			size: async () => { order.push("size"); live = false; return undefined; },
			whenVerified: () => new Promise<void>((resolve) => { reconnect = () => { live = true; order.push("verified"); resolve(); }; }),
			streamSource: (_sessionId: string, path: string) => { order.push(live ? "source" : "stale source"); return { uri: `http://machine/files/${path}` }; },
		}), "ao-1", { ...artifact, size: 0 });
		await vi.waitFor(() => expect(reconnect).toBeDefined());
		expect(order).toEqual(["size"]);
		expect(fake.events).not.toContain("download");
		reconnect!();
		await expect(saving).resolves.toBe("saved");
		expect(order).toEqual(["size", "verified", "source"]);
	});

	it("gives up on a machine that stays away, and frees the next save", async () => {
		vi.useFakeTimers();
		try {
			// As heldBackend's: no end of its own, only when cancelled.
			const whenVerified = (signal?: AbortSignal) => new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("Request cancelled"))));
			const saving = saveArtifactToDevice(backend({ verified: () => false, whenVerified }), "ao-1", artifact);
			const failed = expect(saving).rejects.toThrow("Couldn't reach your machine.");
			await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
			await failed;
			expect(fake.events).not.toContain("download");
			await expect(saveArtifactToDevice(backend(), "ao-1", artifact)).resolves.toBe("saved");
		} finally {
			vi.useRealTimers();
		}
	});

	it("gives asking the size and waiting for the connection one deadline between them", async () => {
		vi.useFakeTimers();
		try {
			// Both as heldBackend's while the machine is away: they end only when cancelled.
			const untilCancelled = <T,>(signal?: AbortSignal) => new Promise<T>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("Request cancelled"))));
			const saving = saveArtifactToDevice(backend({
				verified: () => false,
				size: (_sessionId: string, _path: string, signal?: AbortSignal) => untilCancelled<number | undefined>(signal),
				whenVerified: (signal?: AbortSignal) => untilCancelled<void>(signal),
			}), "ao-1", { ...artifact, size: 0 });
			const failed = expect(saving).rejects.toThrow("Couldn't reach your machine.");
			await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
			await failed;
			expect(fake.events).not.toContain("download");
		} finally {
			vi.useRealTimers();
		}
	});

	it("checks the room the download starts with, after waiting for the connection", async () => {
		const saving = saveArtifactToDevice(backend({
			verified: () => false,
			// The phone fills up while the connection comes back.
			whenVerified: async () => { fake.available = 300 * MB; },
		}), "ao-1", { ...artifact, size: 40 * MB });
		await expect(saving).rejects.toThrow("The phone needs 36.0 MB more free space to download this file.");
		expect(fake.events).not.toContain("download");
	});

	it("saves one file at a time, and frees the next save when the first ends", async () => {
		let finish!: (saved: boolean) => void;
		fake.saveResult = new Promise<boolean>((resolve) => { finish = resolve; });
		const first = saveArtifactToDevice(backend(), "ao-1", artifact);
		await expect(saveArtifactToDevice(backend(), "ao-1", artifact)).rejects.toBeInstanceOf(ArtifactSaveBusyError);
		finish(true);
		await expect(first).resolves.toBe("saved");
		fake.saveResult = true;
		await expect(saveArtifactToDevice(backend(), "ao-1", artifact)).resolves.toBe("saved");
	});

	it("asks Cloud for fresh access when the download is refused, and says to try again", async () => {
		fake.downloadError = new Error("Unable to download a file: response has status 403");
		const renew = vi.fn();
		await expect(saveArtifactToDevice(backend({ renew }), "ao-1", artifact)).rejects.toThrow("Access to the file expired. Try again.");
		expect(renew).toHaveBeenCalledOnce();
		expect(fake.saves).toEqual([]);
		expect(fake.events.at(-1)).toBe("delete cache/artifact-saves");
	});

	it("says a file that is gone is gone", async () => {
		fake.downloadError = new Error("Unable to download a file: response has status: 404");
		await expect(saveArtifactToDevice(backend(), "ao-1", artifact)).rejects.toThrow("The file is no longer in this session's artifacts.");
	});

	it("refuses a path the phone can't request", async () => {
		await expect(saveArtifactToDevice(backend({ streamSource: () => undefined }), "ao-1", artifact)).rejects.toThrow("Its path isn't one the phone can request.");
		expect(fake.events).not.toContain("download");
	});
});

describe("saveArtifactToDevice size limits", () => {
	it("refuses a file over 1 GB before downloading it", async () => {
		const large = { ...artifact, name: "demo.mp4", size: MAX_ARTIFACT_SAVE_BYTES + 1 };
		const saving = saveArtifactToDevice(backend(), "ao-1", large);
		await expect(saving).rejects.toBeInstanceOf(ArtifactSaveSpaceError);
		await expect(saveArtifactToDevice(backend(), "ao-1", large)).rejects.toThrow("This file is 1.0 GB. The phone downloads files up to 1 GB.");
		expect(fake.events).not.toContain("download");
	});

	it("refuses a file the phone has no room for, saying how much to free", async () => {
		fake.available = 300 * MB;
		await expect(saveArtifactToDevice(backend(), "ao-1", { ...artifact, size: 40 * MB })).rejects.toThrow("The phone needs 36.0 MB more free space to download this file.");
		expect(fake.events).not.toContain("download");
		expect(fake.events.at(-1)).toBe("delete cache/artifact-saves");
	});

	it("asks for a size the list doesn't give, and checks it", async () => {
		const size = vi.fn(async () => MAX_ARTIFACT_SAVE_BYTES * 2);
		await expect(saveArtifactToDevice(backend({ size }), "ao-1", { ...artifact, size: 0 })).rejects.toBeInstanceOf(ArtifactSaveSpaceError);
		expect(size).toHaveBeenCalledWith("ao-1", artifact.path, expect.any(AbortSignal));
		expect(fake.events).not.toContain("download");
	});

	it("checks a file that grew past the limit after it was listed", async () => {
		fake.downloadedSize = MAX_ARTIFACT_SAVE_BYTES + MB;
		await expect(saveArtifactToDevice(backend(), "ao-1", artifact)).rejects.toBeInstanceOf(ArtifactSaveSpaceError);
		expect(fake.saves).toEqual([]);
		expect(fake.events.at(-1)).toBe("delete cache/artifact-saves");
	});

	it("checks there is room for the saved copy once a file of unknown size is downloaded", async () => {
		// Enough for the reserve alone, which is all an unknown size is checked against first.
		fake.available = 300 * MB;
		fake.downloadedSize = 100 * MB;
		await expect(saveArtifactToDevice(backend({ size: async () => undefined }), "ao-1", { ...artifact, size: 0 })).rejects.toThrow("The phone needs 56.0 MB more free space to save this file.");
		expect(fake.saves).toEqual([]);
		expect(fake.events.at(-1)).toBe("delete cache/artifact-saves");
	});

	it("checks a size no one could tell once the file is downloaded, and keeps nothing over the limit", async () => {
		fake.downloadedSize = MAX_ARTIFACT_SAVE_BYTES + MB;
		await expect(saveArtifactToDevice(backend({ size: async () => undefined }), "ao-1", { ...artifact, size: 0 })).rejects.toThrow("The phone downloads files up to 1 GB.");
		expect(fake.saves).toEqual([]);
		expect(fake.events.at(-1)).toBe("delete cache/artifact-saves");
	});
});

describe("saveSpaceProblem", () => {
	it("allows a file within the limit when the phone has room for two copies and the reserve", () => {
		expect(saveSpaceProblem(100 * MB, 200 * MB + SAVE_SPACE_RESERVE_BYTES)).toBeUndefined();
		expect(saveSpaceProblem(MAX_ARTIFACT_SAVE_BYTES, Number.POSITIVE_INFINITY)).toBeUndefined();
	});

	it("says what is wrong otherwise", () => {
		expect(saveSpaceProblem(MAX_ARTIFACT_SAVE_BYTES + 1, Number.POSITIVE_INFINITY)).toContain("up to 1 GB");
		expect(saveSpaceProblem(100 * MB, 200 * MB + SAVE_SPACE_RESERVE_BYTES - 1)).toContain("more free space");
	});

	it("checks an unknown size against the reserve alone", () => {
		expect(saveSpaceProblem(undefined, SAVE_SPACE_RESERVE_BYTES)).toBeUndefined();
		expect(saveSpaceProblem(undefined, SAVE_SPACE_RESERVE_BYTES - 1)).toContain("more free space");
	});
});

describe("saveFileName", () => {
	it("keeps the artifact's name, without characters a file name can't hold", () => {
		expect(saveFileName("ganesh-stuti-ukulele.html")).toBe("ganesh-stuti-ukulele.html");
		expect(saveFileName("Q3: plan/draft.md")).toBe("Q3_ plan_draft.md");
		expect(saveFileName("  notes.txt ")).toBe("notes.txt");
	});

	it("names a file with no usable name \"artifact\"", () => {
		expect(saveFileName("..")).toBe("artifact");
		expect(saveFileName("")).toBe("artifact");
	});
});

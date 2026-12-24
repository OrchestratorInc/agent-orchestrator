import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationItem } from "../types/conversation";

const BASE = "http://127.0.0.1:3001";

function mediaItem(sequence: number, id: string, kind: "image" | "video"): ConversationItem {
	return {
		kind: "activity",
		id: `act-${id}`,
		sequence,
		revision: 0,
		activityKind: "system",
		status: "completed",
		summary: id,
		createdAt: "2026-12-19T10:00:00Z",
		detail: {
			event: "media",
			media: { id, kind, mimeType: kind === "image" ? "image/png" : "video/mp4", title: id, bytes: 1000, path: `/api/v1/sessions/proj-1/media/${id}` },
		},
	} as ConversationItem;
}

// Each test loads the module fresh: its poster cache and queue are module state.
async function loadWarm() {
	vi.resetModules();
	return import("./chat-media-warm");
}

describe("chat media warming", () => {
	let videos: HTMLVideoElement[];
	let photos: { src: string; crossOrigin: string }[];

	beforeEach(() => {
		videos = [];
		photos = [];
		const create = document.createElement.bind(document);
		vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
			const element = create(tag);
			if (tag === "video") videos.push(element as HTMLVideoElement);
			return element;
		}) as typeof document.createElement);
		vi.stubGlobal("Image", class {
			crossOrigin = "";
			decoding = "";
			src = "";
			constructor() {
				photos.push(this);
			}
			decode() {
				return Promise.resolve();
			}
		});
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
		vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done: BlobCallback) => done(new Blob(["frame"])));
		// Releasing a capture's element reloads it empty, which jsdom does not implement.
		vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
		let made = 0;
		URL.createObjectURL = vi.fn(() => `blob:poster-${++made}`);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		delete (URL as { createObjectURL?: unknown }).createObjectURL;
		delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
	});

	function decodeFirstFrame(video: HTMLVideoElement) {
		Object.defineProperty(video, "videoWidth", { configurable: true, value: 1280 });
		Object.defineProperty(video, "videoHeight", { configurable: true, value: 800 });
		video.dispatchEvent(new Event("loadeddata"));
	}

	it("loads a read chat's photos and draws its videos' first frames, newest first", async () => {
		const warm = await loadWarm();
		const changed = vi.fn();
		warm.subscribeVideoPosters(changed);
		warm.warmChatMedia([mediaItem(1, "a.mp4", "video"), mediaItem(2, "shot.png", "image"), mediaItem(3, "b.mp4", "video")], BASE);

		expect(photos.map((photo) => [photo.src, photo.crossOrigin])).toEqual([[`${BASE}/api/v1/sessions/proj-1/media/shot.png`, "anonymous"]]);
		// The newest video is captured first; both fit the two at a time.
		await vi.waitFor(() => expect(videos).toHaveLength(2));
		expect(videos.map((video) => video.getAttribute("src"))).toEqual([`${BASE}/api/v1/sessions/proj-1/media/b.mp4`, `${BASE}/api/v1/sessions/proj-1/media/a.mp4`]);
		expect(videos[0]!.crossOrigin).toBe("anonymous");

		decodeFirstFrame(videos[0]!);
		await vi.waitFor(() => expect(warm.videoPoster(`${BASE}/api/v1/sessions/proj-1/media/b.mp4`)).toBe("blob:poster-1"));
		expect(changed).toHaveBeenCalledTimes(1);
		// Asking again reuses the drawn frame.
		warm.requestVideoPoster(`${BASE}/api/v1/sessions/proj-1/media/b.mp4`);
		expect(videos).toHaveLength(2);
	});

	it("draws at most two at a time and takes the latest request next", async () => {
		const warm = await loadWarm();
		for (const id of ["1.mp4", "2.mp4", "3.mp4", "4.mp4"]) warm.requestVideoPoster(`${BASE}/m/${id}`);
		await vi.waitFor(() => expect(videos).toHaveLength(2));
		expect(videos.map((video) => video.getAttribute("src"))).toEqual([`${BASE}/m/4.mp4`, `${BASE}/m/3.mp4`]);
		// The chat just opened asks for its video while those draw.
		warm.requestVideoPoster(`${BASE}/m/opened.mp4`);
		decodeFirstFrame(videos[0]!);
		await vi.waitFor(() => expect(videos[2]?.getAttribute("src")).toBe(`${BASE}/m/opened.mp4`));
	});

	it("leaves the player to load a video whose frame cannot be drawn", async () => {
		const warm = await loadWarm();
		warm.requestVideoPoster(`${BASE}/m/broken.mp4`);
		await vi.waitFor(() => expect(videos).toHaveLength(1));
		videos[0]!.dispatchEvent(new Event("error"));
		// Given up, so the next request tries again rather than waiting forever.
		warm.requestVideoPoster(`${BASE}/m/again.mp4`);
		await vi.waitFor(() => expect(videos).toHaveLength(2));
		expect(warm.videoPoster(`${BASE}/m/broken.mp4`)).toBeUndefined();
		// A chat read again (every refresh while a turn streams) does not download it again.
		warm.requestVideoPoster(`${BASE}/m/broken.mp4`);
		expect(videos).toHaveLength(2);
	});

	it("keeps the newest hundred first frames and frees the oldest", async () => {
		const warm = await loadWarm();
		URL.revokeObjectURL = vi.fn();
		for (let index = 0; index <= 100; index++) {
			warm.requestVideoPoster(`${BASE}/m/${index}.mp4`);
			await vi.waitFor(() => expect(videos).toHaveLength(index + 1));
			decodeFirstFrame(videos[index]!);
			await vi.waitFor(() => expect(warm.videoPoster(`${BASE}/m/${index}.mp4`)).toBeDefined());
		}
		expect(warm.videoPoster(`${BASE}/m/0.mp4`)).toBeUndefined();
		expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:poster-1");
		expect(warm.videoPoster(`${BASE}/m/100.mp4`)).toBe("blob:poster-101");
	});

	it("warms nothing without a daemon address", async () => {
		const warm = await loadWarm();
		warm.warmChatMedia([mediaItem(1, "a.mp4", "video")], "");
		expect(videos).toHaveLength(0);
	});
});

import type { ConversationItem } from "../types/conversation";
import { getApiBaseUrl, mediaBaseUrl } from "./api-client";
import { mediaCrossOrigin } from "./file-media";
import { readMediaRef } from "./render-frame";
import { releaseVideo } from "./video-playback";

/**
 * Chat photos and videos are loaded as soon as their chat is read (a sidebar
 * row's hover prefetch reads it before the session opens), not when the thread
 * mounts. A photo is fetched and decoded, so its <img> paints in its first
 * frame. A video's first frame is drawn to an image (its poster), which the
 * player shows over the frame until playback starts: a <video> that has just
 * mounted, or one a hidden session view kept, is black until Chromium decodes
 * a frame for it, and an image is not.
 */

/** A chat opens at its end, so only a page's newest photos and videos are warmed. */
const WARM_PER_PAGE = 12;
/** Videos whose first frame is drawn at once; the rest wait their turn. */
const POSTER_CONCURRENCY = 2;
/** A poster's longest side: sharp at the inline player's widest on a 2x display. */
const POSTER_MAX_SIDE = 1600;
/** A capture that has not drawn by now is given up; the player loads the video itself. */
const POSTER_TIMEOUT_MS = 20_000;
/** Decoded photos kept warm, oldest dropped first. */
const MAX_WARM_PHOTOS = 200;
/** Drawn first frames kept, oldest dropped (and its image freed) first. */
const MAX_POSTERS = 100;

/** The URL a local chat photo or video loads from; InlineMedia uses the same one. */
export function localMediaSrc(path: string, baseUrl = getApiBaseUrl()): string | null {
	return baseUrl ? `${mediaBaseUrl(baseUrl)}${path}` : null;
}

const warmPhotos = new Map<string, HTMLImageElement>();

function warmPhoto(src: string): void {
	if (warmPhotos.has(src)) return;
	const image = new Image();
	const crossOrigin = mediaCrossOrigin(src);
	// The thread's <img> asks with the same CORS mode, so it reuses this load.
	if (crossOrigin) image.crossOrigin = crossOrigin;
	image.decoding = "async";
	image.src = src;
	if (typeof image.decode === "function") void image.decode().catch(() => warmPhotos.delete(src));
	warmPhotos.set(src, image);
	if (warmPhotos.size > MAX_WARM_PHOTOS) {
		const oldest = warmPhotos.keys().next().value;
		if (oldest !== undefined) warmPhotos.delete(oldest);
	}
}

const posters = new Map<string, string>();
// A video whose frame could not be drawn is not tried again: a chat is read
// again on every refresh while a turn streams, and the player loads it itself.
const failedPosters = new Set<string>();
const pending: string[] = [];
const capturing = new Set<string>();
const posterListeners = new Set<() => void>();

/** The drawn first frame of a chat video, once captured. */
export function videoPoster(src: string | null | undefined): string | undefined {
	return src ? posters.get(src) : undefined;
}

/** useSyncExternalStore subscription for videoPoster. */
export function subscribeVideoPosters(listener: () => void): () => void {
	posterListeners.add(listener);
	return () => {
		posterListeners.delete(listener);
	};
}

let pumpScheduled = false;

/**
 * Queues a chat video's first frame to be drawn. The newest request goes
 * first, so the chat being opened is captured ahead of ones read earlier.
 * Captures start a microtask later, so every request made together (a read
 * page's videos, or the players one render mounts, both oldest first) is
 * queued before any starts and the newest of them is taken first.
 */
export function requestVideoPoster(src: string): void {
	if (posters.has(src) || capturing.has(src) || failedPosters.has(src)) return;
	const queued = pending.indexOf(src);
	if (queued >= 0) pending.splice(queued, 1);
	pending.push(src);
	if (pumpScheduled) return;
	pumpScheduled = true;
	queueMicrotask(() => {
		pumpScheduled = false;
		pumpPosters();
	});
}

function pumpPosters(): void {
	while (capturing.size < POSTER_CONCURRENCY && pending.length > 0) {
		const src = pending.pop()!;
		capturing.add(src);
		void capturePoster(src).then((url) => {
			capturing.delete(src);
			if (url) {
				posters.set(src, url);
				if (posters.size > MAX_POSTERS) {
					const [oldest, oldUrl] = posters.entries().next().value!;
					posters.delete(oldest);
					URL.revokeObjectURL(oldUrl);
				}
				posterListeners.forEach((listener) => listener());
			} else {
				failedPosters.add(src);
			}
			pumpPosters();
		});
	}
}

function capturePoster(src: string): Promise<string | null> {
	return new Promise((resolve) => {
		const video = document.createElement("video");
		let settled = false;
		const finish = (url: string | null) => {
			if (settled) return;
			settled = true;
			window.clearTimeout(timer);
			// Stops the download: the player reads the file itself, from the HTTP cache.
			releaseVideo(video);
			resolve(url);
		};
		const timer = window.setTimeout(() => finish(null), POSTER_TIMEOUT_MS);
		video.muted = true;
		video.playsInline = true;
		// "auto": a metadata-only load can stop before it decodes the first frame.
		video.preload = "auto";
		const crossOrigin = mediaCrossOrigin(src);
		// Without CORS the frame would taint the canvas and could not be read back.
		if (crossOrigin) video.crossOrigin = crossOrigin;
		video.addEventListener("error", () => finish(null), { once: true });
		video.addEventListener("loadeddata", () => {
			const width = video.videoWidth;
			const height = video.videoHeight;
			const canvas = document.createElement("canvas");
			const context = width > 0 && height > 0 ? canvas.getContext("2d") : null;
			if (!context) return finish(null);
			const scale = Math.min(1, POSTER_MAX_SIDE / Math.max(width, height));
			canvas.width = Math.round(width * scale);
			canvas.height = Math.round(height * scale);
			try {
				context.drawImage(video, 0, 0, canvas.width, canvas.height);
			} catch {
				return finish(null);
			}
			// Encoded off the main thread, unlike toDataURL.
			canvas.toBlob((blob) => finish(blob ? URL.createObjectURL(blob) : null), "image/webp", 0.9);
		}, { once: true });
		video.src = src;
	});
}

/** Warms the newest photos and videos in a page of a local chat that was just read. */
export function warmChatMedia(items: readonly ConversationItem[], baseUrl = getApiBaseUrl()): void {
	if (typeof document === "undefined" || !baseUrl) return;
	const found: { kind: "image" | "video"; src: string }[] = [];
	for (let index = items.length - 1; index >= 0 && found.length < WARM_PER_PAGE; index--) {
		const item = items[index]!;
		if (item.kind !== "activity" || item.activityKind !== "system") continue;
		const media = readMediaRef(item.detail);
		const src = media ? localMediaSrc(media.path, baseUrl) : null;
		if (media && src) found.push({ kind: media.kind, src });
	}
	// Oldest first, so the newest, requested last, is taken first from the queue.
	for (const { kind, src } of found.reverse()) {
		if (kind === "image") warmPhoto(src);
		else requestVideoPoster(src);
	}
}

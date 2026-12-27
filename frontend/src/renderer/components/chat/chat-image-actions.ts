/**
 * Copy and save for a chat image's resolved URL.
 *
 * Loopback images on the origins connect-src allows (http 127.0.0.1 and
 * *.localhost: the daemon and remote-host proxies) load in CORS mode, so the
 * renderer reads them itself: the remote proxy rejects a main-process fetch
 * because it carries Sec-Fetch-Site without Origin. Other http(s) images are
 * read by the main process (see `main/chat-image-ipc.ts`); inline `data:` and
 * `blob:` sources are read in place.
 */

import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { MAX_CHAT_IMAGE_BYTES } from "../../../shared/chat-image";
import { aoBridge } from "../../lib/bridge";

const EXTENSION_BY_MIME: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/bmp": "bmp",
	"image/svg+xml": "svg",
	"image/avif": "avif",
};

type ImageBytes = { bytes: Uint8Array; mimeType: string };

async function loadChatImage(url: string): Promise<ImageBytes> {
	const resolved = new URL(url, window.location.href);
	const loopback = resolved.protocol === "http:" && (resolved.hostname === "127.0.0.1" || resolved.hostname.endsWith(".localhost"));
	if ((resolved.protocol === "http:" || resolved.protocol === "https:") && !loopback) {
		return aoBridge.chatImage.fetch(resolved.toString());
	}
	const response = await fetch(resolved);
	if (!response.ok) throw new AoError("CHAT_IMAGE_FETCH_FAILED", `Image request failed (${response.status})`);
	if (loopback && Number(response.headers.get("content-length")) > MAX_CHAT_IMAGE_BYTES) throw new AoError("CHAT_IMAGE_TOO_LARGE", "Image is too large");
	const blob = await response.blob();
	const mimeType = blob.type.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	if (loopback && !mimeType.startsWith("image/")) throw new AoError("CHAT_IMAGE_INVALID_TYPE", "Not an image");
	if (loopback && blob.size > MAX_CHAT_IMAGE_BYTES) throw new AoError("CHAT_IMAGE_TOO_LARGE", "Image is too large");
	return { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType };
}

/** Re-encode as PNG, the one format every clipboard target accepts. */
async function toPng({ bytes, mimeType }: ImageBytes): Promise<Uint8Array> {
	if (mimeType === "image/png") return bytes;
	const objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mimeType }));
	try {
		const image = new Image();
		image.src = objectUrl;
		await image.decode();
		const canvas = document.createElement("canvas");
		canvas.width = image.naturalWidth;
		canvas.height = image.naturalHeight;
		const context = canvas.getContext("2d");
		if (!context) throw new AoError("CHAT_IMAGE_CANVAS_UNAVAILABLE", "Canvas is unavailable");
		context.drawImage(image, 0, 0);
		const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
		if (!png) throw new AoError("CHAT_IMAGE_ENCODE_FAILED", "Could not encode image");
		return new Uint8Array(await png.arrayBuffer());
	} finally {
		URL.revokeObjectURL(objectUrl);
	}
}

/**
 * The name to offer when saving: the URL's own file name when it has one,
 * otherwise the image's label, with an extension that matches its bytes.
 */
export function chatImageSaveName(url: string, label: string, mimeType: string): string {
	const extension = EXTENSION_BY_MIME[mimeType] ?? "png";
	let fromUrl = "";
	try {
		const { protocol, pathname } = new URL(url, "http://localhost/");
		if (protocol === "http:" || protocol === "https:") fromUrl = decodeURIComponent(pathname.slice(pathname.lastIndexOf("/") + 1));
	} catch {
		// An unparsable URL falls back to the label.
	}
	if (/\.[A-Za-z0-9]{2,5}$/.test(fromUrl)) return fromUrl;
	const stem = (fromUrl || label).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").trim() || "image";
	return stem.toLowerCase().endsWith(`.${extension}`) ? stem : `${stem}.${extension}`;
}

export async function copyChatImage(url: string, isCurrent: () => boolean = () => true): Promise<void> {
	const png = await toPng(await loadChatImage(url));
	if (isCurrent()) await aoBridge.clipboard.writeImage(png);
}

const CLOUD_ARTIFACT_FILES_ROUTE = "/api/cloud/v1/artifact-files/";
/** The same cap the main process puts on a Cloud read, so a huge file never sits whole in the renderer. */
const MAX_ARTIFACT_MEDIA_BYTES = 100 * 1024 * 1024;

/** Whether a failed read was refused by the host, as an expired link is; the reads name the status in their message. */
export function isLinkRefused(error: unknown): boolean {
	return error instanceof Error && /request failed \((?:401|403)\)/.test(error.message);
}

async function readCapped(response: Response): Promise<Uint8Array> {
	const tooLarge = () => new AoError("ARTIFACT_MEDIA_TOO_LARGE", "File is too large to save from here (over 100 MB)");
	if (Number(response.headers.get("content-length")) > MAX_ARTIFACT_MEDIA_BYTES) {
		await response.body?.cancel().catch(() => undefined);
		throw tooLarge();
	}
	if (!response.body) return new Uint8Array(await response.arrayBuffer());
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (let read = await reader.read(); !read.done; read = await reader.read()) {
		size += read.value.byteLength;
		if (size > MAX_ARTIFACT_MEDIA_BYTES) {
			await reader.cancel().catch(() => undefined);
			throw tooLarge();
		}
		chunks.push(read.value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/**
 * Reads an artifact's image or video the way its element loaded it: here when it
 * loaded with CORS (the daemon and remote-host proxies), otherwise through the
 * main process, since a control plane sends no CORS headers even on localhost.
 */
async function readArtifactMedia(url: string, cors: boolean, kind: "image" | "video"): Promise<ImageBytes> {
	const resolved = new URL(url, window.location.href);
	if (cors || (resolved.protocol !== "http:" && resolved.protocol !== "https:")) {
		const response = await fetch(resolved);
		if (!response.ok) throw new AoError("ARTIFACT_MEDIA_FETCH_FAILED", `Media request failed (${response.status})`);
		const mimeType = (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
		return { bytes: await readCapped(response), mimeType };
	}
	if (resolved.pathname.includes(CLOUD_ARTIFACT_FILES_ROUTE)) {
		// The bytes come without a type; an SVG decodes only with its own, which its name gives.
		const extension = resolved.pathname.slice(resolved.pathname.lastIndexOf(".") + 1).toLowerCase();
		const mimeType = Object.keys(EXTENSION_BY_MIME).find((type) => EXTENSION_BY_MIME[type] === extension || (extension === "jpeg" && type === "image/jpeg")) ?? "";
		return { bytes: await aoBridge.cloudArtifact.fetch(resolved.toString()), mimeType };
	}
	if (kind === "image") return aoBridge.chatImage.fetch(resolved.toString());
	throw new AoError("ARTIFACT_MEDIA_UNREADABLE", "This file can't be read");
}

/** The label's file name, else the URL's, else "". */
function artifactMediaFileName(url: string, label: string): string {
	const named = (value: string) => /\.[A-Za-z0-9]{2,5}$/.test(value) ? value : "";
	let fromUrl = "";
	try {
		const { pathname } = new URL(url, "http://localhost/");
		fromUrl = decodeURIComponent(pathname.slice(pathname.lastIndexOf("/") + 1));
	} catch {
		// An unparsable URL falls back to a generic name.
	}
	return named(label.slice(label.lastIndexOf("/") + 1)) || named(fromUrl);
}

/** The name to offer for a saved artifact file: its own, else a generic one. */
export function artifactMediaSaveName(url: string, label: string, kind: "image" | "video", mimeType: string): string {
	return artifactMediaFileName(url, label) || (kind === "image" ? `image.${EXTENSION_BY_MIME[mimeType] ?? "png"}` : "video.mp4");
}

export async function copyArtifactImage(url: string, cors: boolean): Promise<void> {
	await aoBridge.clipboard.writeImage(await toPng(await readArtifactMedia(url, cors, "image")));
}

/** Resolves false when the user cancels the save dialog. */
export async function saveArtifactMedia(url: string, label: string, cors: boolean, kind: "image" | "video"): Promise<boolean> {
	// An image with no name of its own is read first: its type gives the extension.
	if (kind === "video" || artifactMediaFileName(url, label)) {
		const saved = await aoBridge.artifactMedia.save({ url: new URL(url, window.location.href).toString(), name: artifactMediaSaveName(url, label, kind, "") });
		if (saved !== null) return saved;
	}
	const media = await readArtifactMedia(url, cors, kind);
	return aoBridge.chatImage.save({ name: artifactMediaSaveName(url, label, kind, media.mimeType), bytes: media.bytes });
}

/** Resolves false when the user cancels the save dialog. */
export async function saveChatImage(url: string, label: string | { fileName: string }): Promise<boolean> {
	const image = await loadChatImage(url);
	const name = typeof label === "string" ? chatImageSaveName(url, label, image.mimeType) : label.fileName;
	return aoBridge.chatImage.save({ name, bytes: image.bytes });
}

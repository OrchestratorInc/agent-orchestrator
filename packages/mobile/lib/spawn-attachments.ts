import type { ComposerTrayItem } from "./chat/ComposerAttachmentTray";
import { localPreview } from "./chat/localPreview";
import type { ComposerImageAsset } from "./chat/composerImages";
import { isPickedVideo, type PickedVideo } from "./chat/pickedVideo";
import { attachmentSizeLabel } from "./cloud/attachments";
import { sniffImageMimeType } from "./imageMime";

export type SpawnAttachment = {
	name: string;
	mimeType: string;
	data: string;
	bytes: number;
	/** The picked local file, kept for images so the sheet can show a thumbnail. */
	previewUri?: string;
	video?: ComposerTrayItem["video"] & { poster: string | null };
};

export type PickedSpawnAttachment = Omit<SpawnAttachment, "data" | "bytes"> & {
	bytes?: number;
	readData: () => Promise<string>;
};

export const MAX_SPAWN_ATTACHMENTS = 8;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;

export function appendSpawnAttachments(
	existing: readonly SpawnAttachment[],
	incoming: readonly SpawnAttachment[],
	/** The largest one file may be: a machine's 50 MB, or less where Orchestrator Cloud takes less. */
	maxFileBytes = MAX_FILE_BYTES,
): { attachments: SpawnAttachment[]; error?: string } {
	const attachments = [...existing];
	let totalBytes = attachments.reduce((sum, item) => sum + item.bytes, 0);
	let error: string | undefined;

	for (const item of incoming) {
		if (attachments.length >= MAX_SPAWN_ATTACHMENTS) {
			error ??= `You can attach up to ${MAX_SPAWN_ATTACHMENTS} files.`;
			break;
		}
		if (item.mimeType.trim().toLowerCase() === "image/svg+xml") {
			error ??= `${item.name} is not a supported attachment type.`;
			continue;
		}
		if (item.bytes > maxFileBytes) {
			error ??= `${item.name} must be under ${attachmentSizeLabel(maxFileBytes)}.`;
			continue;
		}
		if (totalBytes + item.bytes > MAX_TOTAL_BYTES) {
			error ??= "Attachments must total under 100 MB.";
			continue;
		}
		attachments.push(item);
		totalBytes += item.bytes;
	}

	return { attachments, error };
}

const trayKeys = new WeakMap<object, string>();
let sequence = 0;

export function trayFileKey(file: object, key?: string): string {
	const value = key ?? trayKeys.get(file) ?? `file-${++sequence}`;
	trayKeys.set(file, value);
	return value;
}

export function pendingSpawnItems(files: readonly PickedSpawnAttachment[], maxFileBytes = MAX_FILE_BYTES, existing: readonly SpawnAttachment[] = []) {
	let admitted = [...existing];
	return files.slice(0, MAX_SPAWN_ATTACHMENTS).map((file) => {
		const tile = { key: trayFileKey(file), name: file.name, pending: true };
		// The renderer reads the cache file before readSpawnAttachments runs.
		if (!file.bytes || !Number.isSafeInteger(file.bytes) || file.bytes < 0) return { ...tile, previewUri: undefined };
		const next = appendSpawnAttachments(admitted, [{ name: file.name, mimeType: file.mimeType, bytes: file.bytes, data: "" }], maxFileBytes);
		if (next.error) return { ...tile, previewUri: undefined };
		admitted = next.attachments;
		if (file.video) return { ...tile, previewUri: file.video.poster ?? undefined, video: { seconds: file.video.seconds } };
		const previewUri = file.previewUri && /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,/i.test(file.previewUri)
			? file.previewUri : localPreview(file.previewUri, file.mimeType);
		return { ...tile, previewUri };
	});
}

export async function readSpawnAttachments(
	existing: readonly SpawnAttachment[],
	incoming: readonly PickedSpawnAttachment[],
	maxFileBytes = MAX_FILE_BYTES,
	keep: (file: PickedSpawnAttachment) => boolean = () => true,
): Promise<{ attachments: SpawnAttachment[]; error?: string }> {
	// A picked file can be removed while a later file is being read.
	const accepted: { source: PickedSpawnAttachment; file: SpawnAttachment }[] = [];
	const selected = () => [...existing, ...accepted.filter(({ source }) => keep(source)).map(({ file }) => file)];
	const errors = new Map<PickedSpawnAttachment, string>();

	for (const item of incoming) {
		if (!keep(item)) continue;
		if (item.bytes === 0) {
			errors.set(item, `${item.name} is empty.`);
			continue;
		}
		if (typeof item.bytes !== "number" || !Number.isSafeInteger(item.bytes) || item.bytes < 0) {
			errors.set(item, `Could not determine the size of ${item.name}.`);
			continue;
		}
		const candidate: SpawnAttachment = { name: item.name, mimeType: item.mimeType, bytes: item.bytes, data: "", ...(item.previewUri ? { previewUri: item.previewUri } : {}), ...(item.video ? { video: item.video } : {}) };
		const next = appendSpawnAttachments(selected(), [candidate], maxFileBytes);
		if (next.error) {
			errors.set(item, next.error);
			continue;
		}
		try {
			candidate.data = await item.readData();
			if (!keep(item)) continue;
			trayFileKey(candidate, trayFileKey(item));
		} catch (cause) {
			if (!keep(item)) continue;
			errors.set(item, cause instanceof Error ? cause.message : `Could not read ${item.name}.`);
			continue;
		}
		if (!candidate.data.trim()) {
			errors.set(item, `${item.name} is empty.`);
			continue;
		}
		// The daemon names the saved file from this type, so it has to describe
		// the bytes being sent, not the picker's account of the original.
		if (candidate.mimeType.trim().toLowerCase().startsWith("image/")) {
			candidate.mimeType = sniffImageMimeType(candidate.data) ?? candidate.mimeType;
		}
		accepted.push({ source: item, file: candidate });
	}

	return { attachments: selected(), error: [...errors].find(([source]) => keep(source))?.[1] };
}

/** The exported photo file the picker hands back. */
export type PickedPhotoFile = { size: number; base64(): Promise<string> };

/**
 * A photo-library pick, described by the file actually exported. Android
 * compresses anything but PNG to JPEG when `quality < 1`, yet reports the
 * source's type and size, so a WebP, GIF or HEIC would otherwise be sent as
 * JPEG bytes under the source's label and size-checked against the original.
 * The type is corrected from the bytes in `readSpawnAttachments`.
 */
export function photoPickerAttachment(
	asset: { uri: string; fileName?: string | null; mimeType?: string; fileSize?: number | null } | PickedVideo,
	index: number,
	file: PickedPhotoFile | null,
): PickedSpawnAttachment {
	const mimeType = asset.mimeType || "image/jpeg";
	return {
		name: asset.fileName || `photo-${index + 1}.${mimeType.split("/")[1] || "jpg"}`,
		mimeType,
		// An empty native result keeps its position, but has no file to open.
		bytes: file?.size ?? (isPickedVideo(asset) ? asset.bytes : asset.fileSize) ?? 0,
		previewUri: asset.uri || undefined,
		...(isPickedVideo(asset) ? { video: { poster: asset.poster, seconds: asset.seconds } } : {}),
		readData: async () => {
			if (!file) throw new Error("Could not read the selected photo.");
			return file.base64();
		},
	};
}

/**
 * Images pasted into the task's field (see `useImagePaste`), as picks. The
 * native side sends the bytes inline. It leaves out an image over its 10 MB
 * limit, sending only the size, and one it could not read, sending a size of 0;
 * both are dropped here and named in `error` instead of reaching the size
 * checks. `start` numbers the names after what is already attached.
 */
export function pastedSpawnAttachments(
	assets: readonly ComposerImageAsset[],
	start = 0,
	sources: readonly ComposerImageAsset[] = assets,
	keep: (source: ComposerImageAsset) => boolean = () => true,
): { picks: PickedSpawnAttachment[]; error?: string } {
	const picks: PickedSpawnAttachment[] = [];
	const errors: string[] = [];
	assets.forEach((asset, index) => {
		const source = sources[index];
		if (!keep(source)) return;
		const data = asset.base64 ?? "";
		const mimeType = (data && sniffImageMimeType(data)) || asset.mimeType || "image/png";
		const name = `pasted-image-${start + index + 1}.${mimeType.split("/")[1] || "png"}`;
		if (!data) {
			if (asset.overflow) return;
			errors.push(asset.fileSize ? `${name} must be under 10 MB.` : `Could not read ${name}.`);
			return;
		}
		const file = {
			name,
			mimeType,
			bytes: asset.fileSize ?? Math.floor(data.length * 0.75),
			previewUri: `data:${mimeType};base64,${data}`,
			readData: async () => data,
		};
		trayFileKey(file, trayFileKey(source));
		picks.push(file);
	});
	return { picks, error: errors.length ? errors.join(" ") : undefined };
}

/**
 * Joins what an attach left out into one message, skipping any part the
 * message already says: a paste native cut at 8 images and a task that filled
 * up at 8 both say "You can attach up to 8 files."
 */
export function joinAttachmentErrors(...parts: readonly (string | undefined)[]): string | undefined {
	let message = "";
	for (const part of parts) {
		if (!part || message.includes(part)) continue;
		message = message ? `${message} ${part}` : part;
	}
	return message || undefined;
}

/** What the sheet can draw: a photo, or a video's first frame. */
export function spawnAttachmentPreview(item: SpawnAttachment): string | undefined {
	if (item.video) return item.video.poster ?? undefined;
	return item.previewUri && item.mimeType.trim().toLowerCase().startsWith("image/") ? item.previewUri : undefined;
}

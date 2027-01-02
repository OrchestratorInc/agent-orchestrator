import { sniffImageMimeType } from "../imageMime";
import { discardPreview, localPreview } from "./localPreview";
import { readComposerAttachments, updateComposerAttachments, type ComposerAttachment } from "./composerAttachments";
import { isPickedVideo, MAX_VIDEO_BYTES, videoTooLarge, type PickedVideo } from "./pickedVideo";
import type { ChatImage } from "./types";

export const MAX_ATTACHMENTS = 8;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_BYTES_TOTAL = 25 * 1024 * 1024;
export const SUPPORTED_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/bmp"]);

/** Which batch limit a native paste stopped at before reading the rest. */
export type PasteOverflow = "count" | "size";

const OVERFLOW_NOTICES: Record<PasteOverflow, string> = {
	count: `You can attach up to ${MAX_ATTACHMENTS} items.`,
	size: "Images must total under 25 MB.",
};

/** The picker's asset shape; pasted images are mapped onto it so both share one gate. */
export type ComposerImageAsset = {
	uri: string;
	assetId?: string | null;
	fileName?: string | null;
	mimeType?: string | null;
	fileSize?: number | null;
	base64?: string | null;
	preview?: Promise<string>;
	prepare?: () => Promise<ComposerImageAsset>;
	retainForDraft?: () => void;
	cancel?: () => void;
	overflow?: PasteOverflow;
};
export type ImageAttachment = { id: string; kind: "image"; name: string; bytes: number; image: ChatImage };

/**
 * Admits picked or pasted images against the composer's limits, in order, and
 * says why any were left out. `current` is what is already attached.
 */
export function acceptImageAssets(current: readonly { kind: string; bytes?: number }[], assets: readonly ComposerImageAsset[], now = Date.now()): { added: ImageAttachment[]; error?: string } {
	const errors = new Set<string>();
	const candidates = assets.flatMap((asset): ImageAttachment[] => {
		const bytes = asset.fileSize ?? Math.floor((asset.base64?.length ?? 0) * 0.75);
		// Oversized pastes arrive without data, so the size check comes first.
		if (bytes > MAX_IMAGE_BYTES) { errors.add("Each image must be under 10 MB."); return []; }
		if (!asset.base64) { errors.add("Some images couldn't be read and were skipped."); return []; }
		// Typed by the bytes, not the label: pickers report the source file's type
		// but export re-encoded JPEG, and agents reject a mismatched image.
		const mimeType = (sniffImageMimeType(asset.base64) ?? (asset.mimeType || "image/jpeg")).toLowerCase();
		if (!SUPPORTED_IMAGE_TYPES.has(mimeType)) { errors.add("Only PNG, JPEG, GIF, WebP, and BMP images are supported."); return []; }
		return [{ id: `${asset.assetId || asset.uri}-${now}`, kind: "image", name: asset.fileName || "Image", bytes, image: { mimeType, data: asset.base64 } }];
	});
	const added: ImageAttachment[] = [];
	let count = current.length;
	let imageBytes = current.reduce((sum, item) => sum + ((item.kind === "image" || item.kind === "preparing") ? item.bytes ?? 0 : 0), 0);
	for (const item of candidates) {
		if (count >= MAX_ATTACHMENTS) { errors.add(`You can attach up to ${MAX_ATTACHMENTS} items.`); break; }
		if (imageBytes + item.bytes > MAX_IMAGE_BYTES_TOTAL) { errors.add("Images must total under 25 MB."); break; }
		added.push(item);
		count += 1;
		imageBytes += item.bytes;
	}
	return { added, error: errors.size ? [...errors].join(" ") : undefined };
}

/**
 * Adds picked or pasted images to a session's stored attachments and records why
 * any were left out, including those a native paste stopped before reading
 * (`overflow`). Reads and writes the store, never a render's copy, so a pick that
 * outlives its composer still lands. Returns whether any image was added.
 */
export function attachComposerImages(key: string, assets: readonly ComposerImageAsset[], overflow?: PasteOverflow): boolean {
	if (assets.some((asset) => asset.prepare)) return prepareComposerImages(key, assets, overflow);
	let added = 0;
	updateComposerAttachments(key, (current) => {
		const accepted = acceptImageAssets(current.items, assets);
		added = accepted.added.length;
		const skipped = overflow ? OVERFLOW_NOTICES[overflow] : undefined;
		return { items: [...current.items, ...accepted.added], notice: joinNotices(accepted.error, skipped) };
	});
	return added > 0;
}

function acceptVideos(count: number, videos: readonly PickedVideo[], maxBytes: number, now = Date.now()): { added: ComposerAttachment[]; error?: string } {
	const errors = new Set<string>();
	const added: ComposerAttachment[] = [];
	for (const video of videos) {
		if (video.bytes > maxBytes) { errors.add(videoTooLarge(maxBytes)); continue; }
		if (count + added.length >= MAX_ATTACHMENTS) { errors.add(`You can attach up to ${MAX_ATTACHMENTS} items.`); break; }
		added.push({
			id: `${video.uri}-${now}`,
			kind: "resource",
			name: video.fileName,
			bytes: video.bytes,
			resource: { uri: video.uri, name: video.fileName, mimeType: video.mimeType },
			video: { poster: video.poster, seconds: video.seconds },
		});
	}
	return { added, error: errors.size ? [...errors].join(" ") : undefined };
}

/**
 * Adds what was picked in Photos to a session's stored attachments: photos
 * through the same gate as a paste, and videos as files, up to `uploadLimit`
 * each where the session takes less than MAX_VIDEO_BYTES.
 */
export function attachPickedMedia(key: string, assets: readonly (ComposerImageAsset | PickedVideo)[], uploadLimit = MAX_VIDEO_BYTES): void {
	if (assets.some((asset) => "prepare" in asset && asset.prepare)) {
		prepareComposerImages(key, assets, undefined, uploadLimit);
		return;
	}
	attachComposerImages(key, assets.filter((asset): asset is ComposerImageAsset => !isPickedVideo(asset)));
	const videos = assets.filter(isPickedVideo);
	if (!videos.length) return;
	updateComposerAttachments(key, (current) => {
		const accepted = acceptVideos(current.items.length, videos, Math.min(uploadLimit, MAX_VIDEO_BYTES));
		return { items: [...current.items, ...accepted.added], notice: joinNotices(current.notice, accepted.error) };
	});
}

function joinNotices(first: string | undefined, second: string | undefined): string | undefined {
	return second && !first?.includes(second) ? [first, second].filter(Boolean).join(" ") : first;
}

let sequence = 0;

// Reserve order immediately. Only the matching live slot may be promoted
// after native preparation, even if the same draft key has been reused.
export function prepareComposerImages(key: string, assets: readonly ComposerImageAsset[], overflow?: PasteOverflow, uploadLimit = MAX_VIDEO_BYTES): boolean {
	const current = readComposerAttachments(key);
	const slots: ComposerAttachment[] = [];
	function reserve(asset: ComposerImageAsset): ComposerAttachment {
		asset.retainForDraft?.();
		const pending: ComposerAttachment = {
			id: `local-image-${++sequence}`, name: asset.fileName || "Image", kind: "preparing",
			bytes: asset.fileSize ?? 0, cancel: asset.cancel,
			previewUri: localPreview(asset.uri, asset.mimeType, !!asset.prepare),
		};
		const index = slots.push(pending) - 1;
		void asset.preview?.then((previewUri) => {
			const slot = slots[index];
			updateComposerAttachments(key, (state) => {
				if (!state.items.includes(slot)) {
					discardPreview(previewUri);
					return state;
				}
				const replacement = { ...slot, previewUri };
				slots[index] = replacement;
				return { ...state, items: state.items.map((item) => item === slot ? replacement : item) };
			});
		});
		return pending;
	}
	assets.slice(0, Math.max(0, MAX_ATTACHMENTS - current.items.length)).forEach(reserve);
	const limit = overflow ?? (!slots.length && assets.length ? "count" : undefined);
	updateComposerAttachments(key, (state) => ({ items: [...state.items, ...slots], notice: limit && OVERFLOW_NOTICES[limit] }));
	async function prepare() {
		for (const [index, slot] of slots.entries()) {
			if (!readComposerAttachments(key).items.includes(slot)) continue;
			let asset = assets[index];
			try {
				if (asset.prepare) asset = await asset.prepare();
			} catch {
				asset = { ...asset, base64: undefined };
			}
			updateComposerAttachments(key, (state) => {
				const at = state.items.indexOf(slots[index]);
				if (at < 0) return state;
				const others = state.items.filter((item) => item !== slots[index] && item.kind !== "preparing");
				const accepted = isPickedVideo(asset) ? acceptVideos(others.length, [asset], Math.min(uploadLimit, MAX_VIDEO_BYTES)) : acceptImageAssets(others, [asset]);
				const { added } = accepted;
				const error = asset.overflow ? OVERFLOW_NOTICES[asset.overflow] : accepted.error;
				const items = [...state.items];
				if (added.length) items[at] = { ...added[0], id: slot.id, ...(isPickedVideo(asset) ? {} : { previewUri: localPreview(asset.uri, asset.mimeType) }) };
				else {
					items.splice(at, 1);
					// Only a rejected live slot frees capacity for another candidate.
					// Append to the queue so earlier selections are still admitted first.
					if (slots.length < assets.length) {
						const last = items.findLastIndex(item => slots.includes(item));
						items.splice(Math.max(at, last + 1), 0, reserve(assets[slots.length]));
					}
				}
				const skipped = index === slots.length - 1 && slots.length < assets.length;
				let notice = state.notice;
				for (const message of [error, skipped && OVERFLOW_NOTICES.count]) {
					if (message && !notice?.includes(message)) notice = [notice, message].filter(Boolean).join(" ");
				}
				return { items, notice };
			});
		}
	}
	void prepare();
	return slots.length > 0;
}

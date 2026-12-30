import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { sniffImageMimeType } from "../imageMime";
import type { ComposerImageAsset } from "./composerImages";

export const PHOTO_LONG_EDGE = 2048;
/** A long screenshot keeps at least this short edge, so its text stays readable. */
export const PHOTO_SHORT_EDGE_FLOOR = 1024;
const PHOTO_QUALITY = 0.82;

export type PickedPhoto = ComposerImageAsset & { width?: number; height?: number };

export function downscaledSize(width: number | undefined, height: number | undefined): { width: number } | { height: number } | undefined {
	if (!width || !height) return undefined;
	const scale = Math.max(PHOTO_LONG_EDGE / Math.max(width, height), PHOTO_SHORT_EDGE_FLOOR / Math.min(width, height));
	if (scale >= 1) return undefined;
	return width >= height ? { width: Math.round(width * scale) } : { height: Math.round(height * scale) };
}

async function downscalePhoto<T extends PickedPhoto>(photo: T, withBase64: boolean): Promise<T> {
	const size = downscaledSize(photo.width, photo.height);
	const type = (photo.base64 && sniffImageMimeType(photo.base64)) || photo.mimeType?.toLowerCase();
	if (!size || type === "image/gif") return photo;
	const png = type === "image/png";
	const context = ImageManipulator.manipulate(photo.uri).resize(size);
	try {
		const image = await context.renderAsync();
		try {
			const saved = await image.saveAsync({ base64: withBase64, compress: PHOTO_QUALITY, format: png ? SaveFormat.PNG : SaveFormat.JPEG });
			if (withBase64 && !saved.base64) return photo;
			const mimeType = png ? "image/png" : "image/jpeg";
			const shrunk = { ...photo, uri: saved.uri, mimeType, width: saved.width, height: saved.height };
			return saved.base64 ? { ...shrunk, base64: saved.base64, fileSize: Math.floor(saved.base64.length * 0.75) } : { ...shrunk, fileSize: undefined };
		} finally {
			image.release();
		}
	} catch {
		return photo;
	} finally {
		context.release();
	}
}

export function downscalePhotos<T extends PickedPhoto>(photos: readonly T[], { base64 }: { base64: boolean }): Promise<T[]> {
	return Promise.all(photos.map((photo) => downscalePhoto(photo, base64)));
}

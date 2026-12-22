import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as MediaLibrary from "expo-media-library/legacy";
import type { CapturedPhoto } from "./attachPanelStore";
import type { LibraryAccess, LibraryPage, LibraryPhoto } from "./photoLibrary.types";

/** Whether this platform draws the app's own recent photos panel. */
export const PHOTO_PANEL_AVAILABLE = true;

/** A screenful and a half of the panel's three columns. */
export const LIBRARY_PAGE_SIZE = 60;
/** The JPEG quality the system picker is asked for, so both send alike. */
const JPEG_QUALITY = 0.82;
/**
 * The longest side a photo is read at, in pixels. A 48 MP original would take
 * about 200 MB to decode, and its JPEG is often over what an attachment may be.
 */
export const MAX_PHOTO_SIDE = 4096;

/**
 * Asks for the photo library, read only, prompting the first time. "limited"
 * is the few photos the person chose to share.
 */
export async function askForPhotoLibrary(): Promise<LibraryAccess> {
	const permission = await MediaLibrary.requestPermissionsAsync(false, ["photo"]);
	if (!permission.granted) return "none";
	return permission.accessPrivileges === "limited" ? "limited" : "all";
}

/** The library's photos, newest first, a page at a time. */
export async function recentPhotos(after?: string | null): Promise<LibraryPage> {
	const page = await MediaLibrary.getAssetsAsync({
		first: LIBRARY_PAGE_SIZE,
		after: after ?? undefined,
		mediaType: MediaLibrary.MediaType.photo,
		sortBy: [[MediaLibrary.SortBy.creationTime, false]],
	});
	return {
		photos: page.assets.map((asset) => ({ id: asset.id, uri: asset.uri, width: asset.width, height: asset.height, fileName: asset.filename })),
		next: page.hasNextPage ? page.endCursor : null,
	};
}

/**
 * Reads a library photo to attach: upright, as a JPEG (the library keeps
 * HEIC, which most agents can't open), no larger than MAX_PHOTO_SIDE, downloaded
 * from iCloud when it has to be.
 */
export async function readLibraryPhoto(photo: LibraryPhoto, { base64 }: { base64: boolean }): Promise<CapturedPhoto> {
	const context = ImageManipulator.manipulate(photo.uri, { maxWidth: MAX_PHOTO_SIDE, maxHeight: MAX_PHOTO_SIDE });
	try {
		const image = await context.renderAsync();
		try {
			const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: JPEG_QUALITY, base64 });
			return {
				uri: saved.uri,
				width: saved.width,
				height: saved.height,
				mimeType: "image/jpeg",
				base64: saved.base64 ?? null,
				fileName: jpegName(photo.fileName),
			};
		} finally {
			image.release();
		}
	} finally {
		context.release();
	}
}

/** IMG_0001.HEIC → IMG_0001.jpg */
export function jpegName(fileName: string): string {
	const stem = fileName.replace(/\.[^./]+$/, "");
	return `${stem || "photo"}.jpg`;
}

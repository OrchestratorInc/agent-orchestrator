import type { ImagePickerAsset } from "expo-image-picker";
import type { VideoPlayer, VideoThumbnail } from "expo-video";
import { attachmentSizeLabel } from "../cloud/attachments";

/** A video from the photos panel or the system picker: a local copy, sent as a file rather than inline. */
export type PickedVideo = {
	kind: "video";
	uri: string;
	width: number;
	height: number;
	mimeType: string;
	fileName: string;
	bytes: number;
	/** Null when it couldn't be read. */
	seconds: number | null;
	/** Its first frame, small, as a data URI; null when it couldn't be drawn. */
	poster: string | null;
};

export function isPickedVideo(asset: object): asset is PickedVideo {
	return "kind" in asset && asset.kind === "video";
}

/** Under the 100 MB one request through a machine's Cloudflare address may carry. */
export const MAX_VIDEO_BYTES = 95 * 1024 * 1024;

export function videoTooLarge(maxBytes: number): string {
	return `Each video must be under ${attachmentSizeLabel(maxBytes)}.`;
}

/** Twice the composer tile's longest side in points, as sharp as it needs to be. */
const POSTER_SIDE = 320;
const FRAME_TRIES = 20;
const FRAME_RETRY_MS = 50;

/** A video's first frame as a small JPEG data URI, or null when it can't be drawn. */
export async function videoPoster(uri: string): Promise<string | null> {
	try {
		const [{ createVideoPlayer }, { ImageManipulator, SaveFormat }] = await Promise.all([import("expo-video"), import("expo-image-manipulator")]);
		const player = createVideoPlayer(null);
		try {
			await player.replaceAsync(uri);
			const frame = await firstFrame(player);
			if (!frame) return null;
			const context = ImageManipulator.manipulate(frame);
			try {
				const image = await context.renderAsync();
				try {
					const { base64 } = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.7, base64: true });
					return base64 ? `data:image/jpeg;base64,${base64}` : null;
				} finally {
					image.release();
				}
			} finally {
				context.release();
				frame.release();
			}
		} finally {
			player.release();
		}
	} catch {
		return null;
	}
}

/** On iOS replaceAsync resolves just before the player has the video, and until then it has no frames to give. */
async function firstFrame(player: VideoPlayer): Promise<VideoThumbnail | undefined> {
	for (let attempt = 0; attempt < FRAME_TRIES; attempt += 1) {
		const [frame] = await player.generateThumbnailsAsync(0, { maxWidth: POSTER_SIDE, maxHeight: POSTER_SIDE });
		if (frame) return frame;
		await new Promise((resolve) => setTimeout(resolve, FRAME_RETRY_MS));
	}
	return undefined;
}

/** A video from the system picker, with its first frame. */
export async function pickedVideo(asset: ImagePickerAsset): Promise<PickedVideo> {
	const mimeType = asset.mimeType || "video/mp4";
	return {
		kind: "video",
		uri: asset.uri,
		width: asset.width,
		height: asset.height,
		mimeType,
		fileName: asset.fileName || `video.${mimeType === "video/quicktime" ? "mov" : "mp4"}`,
		bytes: asset.fileSize ?? 0,
		seconds: asset.duration ? asset.duration / 1000 : null,
		poster: await videoPoster(asset.uri),
	};
}

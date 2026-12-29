/** A chat image larger than this is not a screenshot; refuse rather than buffer it. */
export const MAX_CHAT_IMAGE_BYTES = 64 * 1024 * 1024;

export const EXTENSION_BY_MIME: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/bmp": "bmp",
	"image/svg+xml": "svg",
	"image/avif": "avif",
};

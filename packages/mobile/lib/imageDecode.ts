/**
 * Android's Image decodes a file at its full size unless asked to resize, and
 * by default it asks only for files on the phone: an artifact image read from
 * the machine (one too large to keep, or a file the session does not list)
 * was decoded whole. A 6000 × 6000 screenshot is 144 MB of pixels, and Android
 * refuses to draw a bitmap over 100 MB ("Canvas: trying to draw too large
 * bitmap") by closing the app.
 *
 * With `resizeMethod="resize"` it decodes near the size the image is drawn at.
 * Its decoder shrinks by powers of two, so a picture can come out at up to
 * twice the asked width and height: four times the asked area. The asked size
 * is held to a quarter of the limit, with room to spare.
 */
export const MAX_DECODED_IMAGE_BYTES = 24 << 20;

/**
 * Android's `resizeMultiplier` for an image drawn `width` × `height` points:
 * 1, or less for one drawn so large (a long screenshot at the screen's width)
 * that even at that size it would decode past the limit.
 */
export function imageDecodeMultiplier(width: number, height: number, pixelRatio: number, maxBytes = MAX_DECODED_IMAGE_BYTES): number {
	const bytes = width * pixelRatio * height * pixelRatio * 4;
	if (!(bytes > maxBytes)) return 1;
	return Math.sqrt(maxBytes / bytes);
}

/**
 * Above this, an artifact image's preview (a strip tile, a gallery card) is
 * decoded at the size it is drawn (expo-image's `enforceEarlyResizing`; Android
 * already does): decoded whole on iOS, a 6000 × 6000 screenshot took over
 * 300 MB for one 56-point tile. Below it, it is decoded whole, so a cropped
 * preview stays sharp: early resizing fits the whole picture in the view, and
 * `cover` then enlarges it.
 */
export const LARGE_IMAGE_PREVIEW_BYTES = 8 << 20;

/** Whether an image file of `bytes` is decoded at its preview's size. */
export function previewDecodesAtViewSize(bytes: number): boolean {
	return bytes > LARGE_IMAGE_PREVIEW_BYTES;
}

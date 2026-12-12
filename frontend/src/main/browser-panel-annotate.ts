import { nativeImage } from "electron";
import {
	annotateBgraBitmap,
	base64ToBytes,
	bytesToBase64,
	engineError,
} from "@ao/browser-engine-optional";
import type { AnnotatePngFn, Annotation } from "./browser-host/engine-contract";

export const annotatePanelPng: AnnotatePngFn = (
	pngBase64: string,
	items: readonly Annotation[],
	viewport: { width: number; height: number },
): string => {
	const inputBytes = base64ToBytes(pngBase64, engineError);
	const img = nativeImage.createFromBuffer(Buffer.from(inputBytes));
	const size = img.getSize();
	if (size.width <= 0 || size.height <= 0) {
		throw engineError("SCREENSHOT_UNAVAILABLE", "Screenshot image size is invalid");
	}
	const bitmap = new Uint8Array(img.toBitmap());
	const scaleX = viewport.width > 0 ? size.width / viewport.width : 1;
	const scaleY = viewport.height > 0 ? size.height / viewport.height : scaleX;
	annotateBgraBitmap(bitmap, size.width, size.height, items, scaleX, scaleY);
	const encoded = nativeImage
		.createFromBitmap(Buffer.from(bitmap), { width: size.width, height: size.height })
		.toPNG();
	return bytesToBase64(new Uint8Array(encoded));
};

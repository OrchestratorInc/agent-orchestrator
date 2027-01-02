import { symbols } from "../symbols";
import type { CameraMenuIcons } from "./cameraMenuIcons.types";

export type { CameraMenuIcons } from "./cameraMenuIcons.types";

/**
 * Leading glyphs for the camera panel's "⋯" menu. iOS names the SF Symbol;
 * ./cameraMenuIcons.android hands Compose the bundled drawables, since an
 * Android menu item draws only an image source.
 */
export const cameraMenuIcons: CameraMenuIcons = {
	flip: symbols.flipCamera.ios,
	flashOff: symbols.flashOff.ios,
	flashAuto: symbols.flashAuto.ios,
	flashOn: symbols.flashOn.ios,
};

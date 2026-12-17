import { symbols } from "../symbols";
import { materialDrawable } from "../toolbarIcon.android";
import type { CameraMenuIcons } from "./cameraMenuIcons.types";

export type { CameraMenuIcons } from "./cameraMenuIcons.types";

// A Compose menu item draws only an image source, so each glyph is the shared
// registry's drawable for the Material Symbol of the registry entry iOS names.
export const cameraMenuIcons: CameraMenuIcons = {
	flip: materialDrawable(symbols.flipCamera.android),
	flashOff: materialDrawable(symbols.flashOff.android),
	flashAuto: materialDrawable(symbols.flashAuto.android),
	flashOn: materialDrawable(symbols.flashOn.android),
};

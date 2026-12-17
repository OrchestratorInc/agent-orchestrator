import { radius, space } from "../tokens";

/** The gap between the camera panel and the screen's sides and foot. */
export const PANEL_INSET = space.md;
/** The most of the screen's height the panel takes, so some of the page stays in view above it. */
export const PANEL_MAX_HEIGHT_SHARE = 0.7;
/**
 * The panel's corner where the screen's own corners are rounded: an iPhone
 * with a home indicator draws about 55pt, so the panel's corner, PANEL_INSET
 * inside it, runs concentric with the glass.
 */
const ROUNDED_SCREEN_CORNER = 44;

export type PanelFrame = { width: number; height: number; corner: number };

/**
 * The camera panel's size: the screen's width less the insets, at the photo's
 * own 3:4, so the preview shows exactly what the photo will hold. On a short
 * or wide screen (an iPad) it is capped by height and centred.
 */
export function cameraPanelFrame(screen: { width: number; height: number }, roundedScreen: boolean): PanelFrame {
	const height = Math.min(((screen.width - PANEL_INSET * 2) * 4) / 3, screen.height * PANEL_MAX_HEIGHT_SHARE);
	return {
		width: Math.round((height * 3) / 4),
		height: Math.round(height),
		corner: roundedScreen ? ROUNDED_SCREEN_CORNER : radius.xxl,
	};
}

/**
 * The zoom a pinch asks for, from the zoom when it started and the pinch's
 * scale, so the picture grows with the fingers on both platforms.
 *
 * expo-camera's `zoom` runs 0 to 1 but means different things: iOS sets the
 * factor exponentially from the lens's widest to its most (which reaches about
 * 100x digitally), and Android sets the ratio linearly from 1x to its most
 * (about 8x on a phone). Neither tells us its most, so these use typical ones.
 */
export function pinchedZoom(platform: "ios" | "android", start: number, scale: number): number {
	const next = platform === "ios"
		? start + Math.log(Math.max(scale, 0.01)) / Math.log(IOS_ZOOM_RANGE)
		// 0 and 1/max are both 1x on Android, so a pinch out from 0 starts there.
		: Math.max(start, 1 / ANDROID_MAX_RATIO) * scale;
	return Math.min(1, Math.max(0, next));
}

const IOS_ZOOM_RANGE = 100;
const ANDROID_MAX_RATIO = 8;

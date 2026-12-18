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

/** A box on screen with its corner radius: what the panel animates between. */
export type PanelBox = { x: number; y: number; width: number; height: number; corner: number };

/**
 * Where the panel rests in the overlay: centred, PANEL_INSET above the foot.
 * Square-cornered screens (Android phones, older iPhones) also clear the home
 * indicator or navigation bar; a rounded screen's corner already holds it.
 */
export function cameraPanelRest(frame: PanelFrame, area: { width: number; height: number }, bottomInset: number): PanelBox {
	const bottom = PANEL_INSET + (frame.corner === radius.xxl ? bottomInset : 0);
	return {
		x: (area.width - frame.width) / 2,
		y: area.height - bottom - frame.height,
		width: frame.width,
		height: frame.height,
		corner: frame.corner,
	};
}

/** How far a drag must carry the panel, or how fast, for letting go to close it. */
export const DRAG_DISMISS_DISTANCE = 96;
export const DRAG_DISMISS_VELOCITY = 900;
/** How far the panel shrinks under the finger at most, as a share of its size. */
const DRAG_MAX_SHRINK = 0.2;
/** The drag distance over which it reaches that. */
const DRAG_SHRINK_SPAN = 640;
/** The least a thrown panel travels past where it was let go. */
const THROW_MIN_TRAVEL = 360;
/** How much of a second's worth of the throw's speed it carries on for. */
const THROW_CARRY = 0.3;

/**
 * Whether letting go of a drag closes the panel: dragged far enough in any
 * direction, or flung fast enough away from where it rests. A quick flick
 * back towards the middle keeps it open.
 */
export function shouldDismissDrag(dx: number, dy: number, vx: number, vy: number): boolean {
	"worklet";
	if (Math.hypot(dx, dy) >= DRAG_DISMISS_DISTANCE) return true;
	const speed = Math.hypot(vx, vy);
	return speed >= DRAG_DISMISS_VELOCITY && vx * dx + vy * dy >= 0;
}

/** The panel's scale while dragged: smaller the further it goes, as a held card would. */
export function dragShrink(dx: number, dy: number): number {
	"worklet";
	return 1 - DRAG_MAX_SHRINK * Math.min(1, Math.hypot(dx, dy) / DRAG_SHRINK_SPAN);
}

/**
 * Where a panel let go past the threshold ends up: carried on along the
 * throw, or along the drag when it was let go still, far enough to leave.
 */
export function throwTarget(dx: number, dy: number, vx: number, vy: number): { x: number; y: number } {
	"worklet";
	const speed = Math.hypot(vx, vy);
	const moving = speed > DRAG_DISMISS_VELOCITY / 4;
	const length = moving ? speed : Math.hypot(dx, dy) || 1;
	const ux = (moving ? vx : dx) / length;
	const uy = (moving ? vy : dy) / length;
	const travel = Math.max(THROW_MIN_TRAVEL, speed * THROW_CARRY);
	return { x: dx + ux * travel, y: dy + uy * travel };
}

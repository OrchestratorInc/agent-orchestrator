import { radius, space } from "../tokens";

/** The gap between a floating panel (one capped by height, on an iPad) and the screen's sides and foot. */
export const PANEL_INSET = space.md;
/** The most of the screen's height the panel takes, so some of the page stays in view above it. */
export const PANEL_MAX_HEIGHT_SHARE = 0.7;
/**
 * The panel's corner where the screen's own corners are rounded: an iPhone
 * with a home indicator draws about 55pt, so the panel's corner, PANEL_INSET
 * inside it, runs concentric with the glass.
 */
const ROUNDED_SCREEN_CORNER = 44;

export type PanelFrame = {
	width: number;
	height: number;
	/** The top corners, and every corner of a floating panel. */
	corner: number;
	/** The foot's corners: square on a flush panel, which the screen's own corners round. */
	bottomCorner: number;
	/** Edge to edge along the screen's foot, so nothing under it shows at its sides or below it. */
	flush: boolean;
};

/**
 * The camera panel's size: on a phone the screen's whole width at the photo's
 * own 3:4, so the preview shows exactly what the photo will hold, standing on
 * the screen's foot. Drawn over the keyboard it covers it all. On a short or
 * wide screen (an iPad) it is capped by height and floats, centred, inside
 * the insets.
 */
export function cameraPanelFrame(screen: { width: number; height: number }, roundedScreen: boolean): PanelFrame {
	const full = (screen.width * 4) / 3;
	const cap = screen.height * PANEL_MAX_HEIGHT_SHARE;
	if (full <= cap) {
		return { width: screen.width, height: Math.round(full), corner: roundedScreen ? ROUNDED_SCREEN_CORNER : radius.xxl, bottomCorner: 0, flush: true };
	}
	const height = Math.min(((screen.width - PANEL_INSET * 2) * 4) / 3, cap);
	const corner = roundedScreen ? ROUNDED_SCREEN_CORNER : radius.xxl;
	return { width: Math.round((height * 3) / 4), height: Math.round(height), corner, bottomCorner: corner, flush: false };
}

/**
 * How far above the panel's foot its controls sit: clear of the home
 * indicator or the navigation bar on a flush panel, whose foot is the screen's.
 */
export function panelFootGap(frame: PanelFrame, bottomInset: number): number {
	return frame.flush ? Math.max(space.xxl, bottomInset + space.md) : space.xxl;
}

/** The frame's corners as a style: its top corners and its foot's. */
export function frameCorners(frame: Pick<PanelFrame, "corner" | "bottomCorner">) {
	return {
		borderTopLeftRadius: frame.corner,
		borderTopRightRadius: frame.corner,
		borderBottomLeftRadius: frame.bottomCorner,
		borderBottomRightRadius: frame.bottomCorner,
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

/**
 * A box on screen with its corner radius: what the panel animates between.
 * `bottomCorner`, when given, rounds its foot differently (a flush panel's).
 */
export type PanelBox = { x: number; y: number; width: number; height: number; corner: number; bottomCorner?: number };

/**
 * Where the panel rests in the overlay. A flush panel stands on the screen's
 * foot. A floating one is centred PANEL_INSET above it; on a square-cornered
 * screen it also clears the home indicator or navigation bar, which a rounded
 * screen's corner already holds.
 */
export function cameraPanelRest(frame: PanelFrame, area: { width: number; height: number }, bottomInset: number): PanelBox {
	const bottom = frame.flush ? 0 : PANEL_INSET + (frame.corner === radius.xxl ? bottomInset : 0);
	return {
		x: (area.width - frame.width) / 2,
		y: area.height - bottom - frame.height,
		width: frame.width,
		height: frame.height,
		corner: frame.corner,
		bottomCorner: frame.bottomCorner,
	};
}

/** How far a drag must carry the panel, or how fast, for letting go to close it. */
export const DRAG_DISMISS_DISTANCE = 96;
export const DRAG_DISMISS_VELOCITY = 900;
/**
 * How steeply a fling must head down to close the panel: at least half as fast
 * down as across, so straight down and towards either bottom corner both do.
 */
const DOWNWARD_SLOPE = 0.5;
/** How far the panel shrinks under the finger at most, as a share of its size. */
const DRAG_MAX_SHRINK = 0.2;
/** The drag distance over which it reaches that. */
const DRAG_SHRINK_SPAN = 640;
/** The least a thrown panel travels past where it was let go. */
const THROW_MIN_TRAVEL = 360;
/** How much of a second's worth of the throw's speed it carries on for. */
const THROW_CARRY = 0.3;

/**
 * Where the panel sits under a drag: straight down, or down towards a bottom
 * corner, never above where it rests and never across on its own. It goes no
 * further across than down, so a sideways drag leaves it where it is.
 */
export function dragOffset(dx: number, dy: number): { x: number; y: number } {
	"worklet";
	const y = Math.max(0, dy);
	return { x: y === 0 ? 0 : Math.max(-y, Math.min(y, dx)), y };
}

function headsDown(x: number, y: number): boolean {
	"worklet";
	return y > 0 && y >= Math.abs(x) * DOWNWARD_SLOPE;
}

/**
 * Whether letting go of a drag closes the panel: carried far enough down, or
 * towards a bottom corner, or flung fast enough that way. Up and sideways never
 * close it, a quick flick back up keeps it open, and so does a long drag that
 * went mostly across, however far the panel followed it down.
 */
export function shouldDismissDrag(dx: number, dy: number, vx: number, vy: number): boolean {
	"worklet";
	if (vy <= -DRAG_DISMISS_VELOCITY / 2) return false;
	const { x, y } = dragOffset(dx, dy);
	if (headsDown(dx, dy) && Math.hypot(x, y) >= DRAG_DISMISS_DISTANCE) return true;
	return headsDown(vx, vy) && Math.hypot(vx, vy) >= DRAG_DISMISS_VELOCITY;
}

/** The panel's scale while dragged: smaller the further down it goes, as a held card would. */
export function dragShrink(dx: number, dy: number): number {
	"worklet";
	const { x, y } = dragOffset(dx, dy);
	return 1 - DRAG_MAX_SHRINK * Math.min(1, Math.hypot(x, y) / DRAG_SHRINK_SPAN);
}

/**
 * Where a panel let go past the threshold ends up: carried on along the
 * throw, or along the drag when it was let go still, far enough to leave, and
 * never upwards.
 */
export function throwTarget(dx: number, dy: number, vx: number, vy: number): { x: number; y: number } {
	"worklet";
	const { x, y } = dragOffset(dx, dy);
	const speed = Math.hypot(vx, vy);
	const moving = speed > DRAG_DISMISS_VELOCITY / 4;
	let uy = Math.max(0, moving ? vy : y);
	// No further across than down, as the drag itself.
	let ux = Math.max(-uy, Math.min(uy, moving ? vx : x));
	const length = Math.hypot(ux, uy);
	if (length === 0) {
		ux = 0;
		uy = 1;
	} else {
		ux /= length;
		uy /= length;
	}
	const travel = Math.max(THROW_MIN_TRAVEL, speed * THROW_CARRY);
	return { x: x + ux * travel, y: y + uy * travel };
}

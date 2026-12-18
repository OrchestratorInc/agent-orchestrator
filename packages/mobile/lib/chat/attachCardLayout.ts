import type { WindowRect } from "./attachPanelStore";
import { radius, space } from "../tokens";

export type CardPlatform = "ios" | "android";

/**
 * A row's height: iOS's 50pt menu row, Material 3's 56dp list item.
 */
export function cardRowHeight(platform: CardPlatform): number {
	return platform === "ios" ? 50 : 56;
}

/** Padding above the first row and below the last. */
export const CARD_PADDING = space.xs;
/** The widest the card gets, and its gap to the screen's sides. */
export const CARD_MAX_WIDTH = 256;
export const CARD_SCREEN_GAP = space.sm;

/**
 * The card's corners: iOS's large continuous rounding, Material 3's large
 * shape (16dp) for menus on Android.
 */
export function cardCorner(platform: CardPlatform): number {
	return platform === "ios" ? radius.xxl : radius.lg;
}

export type CardFrame = WindowRect & {
	/** Where the card grows from, relative to its own top left: the plus's centre. */
	originX: number;
	originY: number;
};

/**
 * Where the attach card sits, in the overlay's coordinates: over the plus that
 * opened it, its bottom left corner on the plus's, the way ChatGPT and Codex
 * grow theirs out of the button. Kept on screen: pulled in from the right edge
 * on a narrow screen and down from the top on a short one.
 */
export function attachCardFrame({ trigger, rows, screen, topInset, platform }: {
	trigger: WindowRect;
	rows: number;
	screen: { width: number; height: number };
	topInset: number;
	platform: CardPlatform;
}): CardFrame {
	const width = Math.min(CARD_MAX_WIDTH, screen.width - CARD_SCREEN_GAP * 2);
	const height = rows * cardRowHeight(platform) + CARD_PADDING * 2;
	const x = Math.max(CARD_SCREEN_GAP, Math.min(trigger.x, screen.width - CARD_SCREEN_GAP - width));
	const y = Math.max(topInset + CARD_SCREEN_GAP, trigger.y + trigger.height - height);
	return {
		x,
		y,
		width,
		height,
		originX: trigger.x + trigger.width / 2 - x,
		originY: trigger.y + trigger.height / 2 - y,
	};
}

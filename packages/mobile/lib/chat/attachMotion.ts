import { Easing } from "react-native-reanimated";

/**
 * How the attach menu and the camera it grows into move, per platform.
 *
 * iOS springs, the way its menus and zoom transitions do: the card pops out
 * of the plus with a hint of overshoot, and the camera settles without one.
 * Android follows Material 3's motion: the emphasized decelerate curve for
 * what arrives and emphasized accelerate for what leaves, over its medium and
 * short durations. Reduced motion swaps every move for a short fade.
 */

/** Material 3's emphasized decelerate: an arrival. */
export const EMPHASIZED_DECELERATE = Easing.bezier(0.05, 0.7, 0.1, 1);
/** Material 3's emphasized accelerate: a departure. */
export const EMPHASIZED_ACCELERATE = Easing.bezier(0.3, 0, 0.8, 0.15);
/** Material 3's standard curve, for a move that starts and ends on screen. */
export const STANDARD = Easing.bezier(0.2, 0, 0, 1);

/** The card popping out of the plus on iOS. */
export const CARD_SPRING = { damping: 18, stiffness: 300, mass: 0.8 } as const;
/** The card opening on Android (M3 medium 2). */
export const CARD_OPEN_MS = 300;
/** The card closing, both platforms (M3 short 3). */
export const CARD_CLOSE_MS = 150;
/** How small the card starts, as a share of its size. */
export const CARD_FROM_SCALE = { ios: 0.3, android: 0.7 } as const;

/** The camera growing out of the card, and a drag that is let go springing back, on iOS. */
export const PANEL_SPRING = { damping: 28, stiffness: 230, mass: 1 } as const;
/** The camera growing out of the card on Android (M3 long 1, as a container transform). */
export const PANEL_OPEN_MS = 450;
/** The camera shrinking into the plus. */
export const PANEL_CLOSE_MS = 300;
/** The camera thrown off the screen by a drag. */
export const PANEL_THROW_MS = 220;
/** A fade standing in for any of these under reduced motion. */
export const REDUCED_FADE_MS = 150;

/**
 * A photo just taken flying into its tile in the composer: on iOS a spring
 * that stops as it arrives rather than overshooting the tile; on Android
 * Material's standard curve over a medium duration.
 */
export const PHOTO_LAND_SPRING = { damping: 26, stiffness: 260, mass: 1, overshootClamping: true } as const;
export const PHOTO_LAND_MS = 400;
/** The still fading in over the live camera as the shutter fires. */
export const PHOTO_FREEZE_MS = 90;
/** The panel fading off the tile once the photo is in place, showing the tile under it. */
export const PHOTO_HANDOFF_MS = 120;

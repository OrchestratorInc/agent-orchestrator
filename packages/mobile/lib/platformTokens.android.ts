import { RADIUS_PX } from "../../shared/theme/foundations.generated";

/** The minimum tappable square: 48dp, from Material 3. */
export const touchTarget: number = 48;

/**
 * A form sheet's top corners, `radius.xxl`. react-native-screens has no system
 * shape to fall back to on Android and draws an unset radius square.
 */
export const sheetCornerRadius: number | undefined = RADIUS_PX["settings-dialog-lg"];

/**
 * An inset-grouped list drawn in React Native: Material 3's connected list,
 * the shape composeGroupedList draws in Compose. Fully rounded at a section's
 * ends, slightly between rows, with a small gap in place of dividers.
 * `radius.xl`, `radius.xs` and `space.hair`, from their source: tokens.ts imports
 * this file, so it cannot import them back.
 */
export const groupedCorner: { outer: number; inner: number; gap: number } = { outer: RADIUS_PX["chat-composer"], inner: RADIUS_PX.xs, gap: 2 };

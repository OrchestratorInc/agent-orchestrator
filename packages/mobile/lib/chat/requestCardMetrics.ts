import { useWindowDimensions } from "react-native";
import { fontScaleCap, touchTarget, type } from "../tokens";

/** The square a choice's checkbox or radio mark is drawn in. */
export const CHOICE_MARK = 24;
const LABEL_CHARACTERS_PER_LINE = 34;
const LABEL_MAX_LINES = 3;

export function useCardFontScale(): number {
	return Math.min(Math.max(useWindowDimensions().fontScale || 1, 1), fontScaleCap.body);
}

/** A native button's height, known before it draws so the card opens at its final size. */
export function cardButtonHeight(label: string, scale: number): number {
	const lines = Math.min(LABEL_MAX_LINES, Math.max(1, Math.ceil((label.length * scale) / LABEL_CHARACTERS_PER_LINE)));
	return Math.round(touchTarget + type.body.lineHeight * (lines * scale - 1));
}

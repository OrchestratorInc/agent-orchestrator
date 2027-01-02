import { useWindowDimensions } from "react-native";
import { fontScaleCap, touchTarget, type } from "../tokens";

/** The square a choice's checkbox or radio mark is drawn in. */
export const CHOICE_MARK = 24;
const LABEL_CHARACTERS_PER_LINE = 34;
const LABEL_MAX_LINES = 3;

export function useCardFontScale(): number {
	return Math.min(Math.max(useWindowDimensions().fontScale || 1, 1), fontScaleCap.body);
}

function labelLines(label: string, scale: number): number {
	return label.split("\n").reduce((lines, part) => {
		const width = [...part].reduce((sum, character) => sum + (character > "\u02ff" ? 2 : 1), 0);
		return lines + Math.max(1, Math.ceil((width * scale) / LABEL_CHARACTERS_PER_LINE));
	}, 0);
}

/** Whether a button surely draws the whole label: an estimate, so the last line it has is kept spare. */
export function cardButtonFits(label: string, scale: number): boolean {
	return labelLines(label, scale) < LABEL_MAX_LINES;
}

/** A native button's height, known before it draws so the card opens at its final size. */
export function cardButtonHeight(label: string, scale: number): number {
	const lines = Math.min(LABEL_MAX_LINES, labelLines(label, scale));
	return Math.round(touchTarget + type.body.lineHeight * (lines * scale - 1));
}

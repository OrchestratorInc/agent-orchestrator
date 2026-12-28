import { Button, Checkbox, CircularProgressIndicator, FilledTonalButton, Host, RadioButton, Text } from "@expo/ui/jetpack-compose";
import { fillMaxSize, size } from "@expo/ui/jetpack-compose/modifiers";
import { View } from "react-native";
import { useTheme, useThemeState } from "../ThemeProvider";
import { font } from "../tokens";
import { stopDiscFill } from "./composerStyles";
import type { CardButtonProps, ChoiceMarkProps } from "./request-card-controls.types";
import { cardButtonHeight, CHOICE_MARK, useCardFontScale } from "./requestCardMetrics";

const BUTTON_PROGRESS = 18;
const MARK_HOST = { width: CHOICE_MARK, height: CHOICE_MARK } as const;

export function ChoiceMark({ multi, selected, disabled }: ChoiceMarkProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	return (
		<View pointerEvents="none" importantForAccessibility="no-hide-descendants">
			<Host colorScheme={scheme} style={MARK_HOST}>
				{multi
					? <Checkbox value={selected} enabled={!disabled} colors={{ checkedColor: t.accent, uncheckedColor: t.textTertiary, checkmarkColor: t.onAccent }} modifiers={[size(CHOICE_MARK, CHOICE_MARK)]} />
					: <RadioButton selected={selected} enabled={!disabled} colors={{ selectedColor: t.accent, unselectedColor: t.textTertiary }} modifiers={[size(CHOICE_MARK, CHOICE_MARK)]} />}
			</Host>
		</View>
	);
}

export function CardButton({ label, primary = false, disabled, sending, onPress }: CardButtonProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const height = cardButtonHeight(label, useCardFontScale());
	const MaterialButton = primary ? Button : FilledTonalButton;
	return (
		<Host colorScheme={scheme} style={{ width: "100%", height }}>
			<MaterialButton
				enabled={!disabled}
				onClick={onPress}
				colors={primary ? { containerColor: t.accent, contentColor: t.onAccent } : { containerColor: stopDiscFill(t), contentColor: t.textPrimary }}
				modifiers={[fillMaxSize()]}
			>
				{sending
					? <CircularProgressIndicator color={t.textSecondary} strokeWidth={2} modifiers={[size(BUTTON_PROGRESS, BUTTON_PROGRESS)]} />
					: <Text maxLines={3} overflow="ellipsis" style={{ typography: "labelLarge", fontFamily: font.semibold, textAlign: "center" }}>{label}</Text>}
			</MaterialButton>
		</Host>
	);
}

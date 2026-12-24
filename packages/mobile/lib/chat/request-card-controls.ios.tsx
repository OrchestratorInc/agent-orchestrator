import { Button, ProgressView, Text } from "@expo/ui/swift-ui";
import { accessibilityLabel, accessibilityValue, buttonBorderShape, buttonStyle, controlSize, disabled as disabledModifier, foregroundStyle, frame, lineLimit, multilineTextAlignment, tint } from "@expo/ui/swift-ui/modifiers";
import { AppSymbol } from "../AppSymbol";
import { InlineHost } from "../native-host";
import { appFont } from "../swiftUIFont";
import { useTheme, useThemeState } from "../ThemeProvider";
import type { CardButtonProps, ChoiceMarkProps } from "./request-card-controls.types";
import { cardButtonHeight, CHOICE_MARK, useCardFontScale } from "./requestCardMetrics";

const FILL = 2000;
const marks = {
	empty: { ios: "circle", android: "check" },
	several: { ios: "checkmark.circle.fill", android: "check" },
	one: { ios: "largecircle.fill.circle", android: "check" },
} as const;

export function ChoiceMark({ multi, selected }: ChoiceMarkProps) {
	const t = useTheme();
	return <AppSymbol name={selected ? multi ? marks.several : marks.one : marks.empty} size={CHOICE_MARK} color={selected ? t.accent : t.textFaint} />;
}

export function CardButton({ label, primary = false, disabled, sending, onPress }: CardButtonProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const height = cardButtonHeight(label, useCardFontScale());
	const ink = primary ? t.onAccent : t.textPrimary;
	return (
		<InlineHost colorScheme={scheme} style={{ width: "100%", height }}>
			<Button
				onPress={onPress}
				modifiers={[
					buttonStyle(primary ? "borderedProminent" : "bordered"),
					buttonBorderShape("capsule"),
					controlSize("regular"),
					tint(primary ? t.accent : t.textSecondary),
					disabledModifier(disabled),
					accessibilityLabel(label),
					...(sending ? [accessibilityValue("In progress")] : []),
				]}
			>
				{sending
					? <ProgressView modifiers={[tint(t.textSecondary), frame({ maxWidth: FILL, maxHeight: FILL })]} />
					: <Text modifiers={[
						appFont("body", { weight: "600" }),
						...(disabled ? [] : [foregroundStyle(ink)]),
						lineLimit(3),
						multilineTextAlignment("center"),
						frame({ maxWidth: FILL, maxHeight: FILL }),
					]}>{label}</Text>}
			</Button>
		</InlineHost>
	);
}

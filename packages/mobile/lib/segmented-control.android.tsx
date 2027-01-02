import { Host, SegmentedButton, SingleChoiceSegmentedButtonRow, Text } from "@expo/ui/jetpack-compose";
import { testID as testIDModifier } from "@expo/ui/jetpack-compose/modifiers";
import { haptics } from "./haptics";
import type { SegmentedControlProps } from "./segmented-control.types";
import { useTheme, useThemeState } from "./ThemeProvider";
import { font } from "./tokens";

export type { SegmentedControlProps } from "./segmented-control.types";

/**
 * A few mutually exclusive choices as Material 3 segmented buttons. Compose
 * checks the chosen segment as well as filling it, so the choice does not rest
 * on colour alone, and gives each segment its 48dp target and radio semantics.
 */
export function SegmentedControl<T extends string>({ options, value, onChange, testID, width, disabled = false }: SegmentedControlProps<T>) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const select = (next: T) => {
		if (next === value) return;
		haptics.select();
		onChange(next);
	};
	return (
		<Host matchContents={{ vertical: true }} colorScheme={scheme} style={{ width }}>
			<SingleChoiceSegmentedButtonRow modifiers={[testIDModifier(testID)]}>
				{options.map((option) => (
					<SegmentedButton
						key={option.value}
						enabled={!disabled}
						selected={option.value === value}
						onClick={() => select(option.value)}
						colors={{
							activeContainerColor: t.accentTint,
							activeContentColor: t.accent,
							activeBorderColor: t.borderStrong,
							inactiveContainerColor: t.bgBase,
							inactiveContentColor: t.textSecondary,
							inactiveBorderColor: t.borderStrong,
						}}
						modifiers={[testIDModifier(`${testID}-${option.value}`)]}
					>
						<SegmentedButton.Label>
							<Text maxLines={1} overflow="ellipsis" style={{ typography: "labelLarge", fontFamily: font.medium }}>
								{option.label}
							</Text>
						</SegmentedButton.Label>
					</SegmentedButton>
				))}
			</SingleChoiceSegmentedButtonRow>
		</Host>
	);
}

import { Picker, Text } from "@expo/ui/swift-ui";
import { disabled as disabledModifier, pickerStyle, tag } from "@expo/ui/swift-ui/modifiers";
import { haptics } from "./haptics";
import type { SegmentedControlProps } from "./segmented-control.types";
import { useThemeState } from "./ThemeProvider";
import { InlineHost } from "./native-host";

export type { SegmentedControlProps } from "./segmented-control.types";

/**
 * A few mutually exclusive choices as a SwiftUI segmented Picker; Material 3
 * segmented buttons in ./segmented-control.android.
 */
export function SegmentedControl<T extends string>({ options, value, onChange, label, testID, width, disabled = false }: SegmentedControlProps<T>) {
	const { scheme } = useThemeState();
	return (
		<InlineHost matchContents={{ vertical: true }} colorScheme={scheme} style={{ width }}>
			<Picker<T>
				label={label}
				selection={value}
				onSelectionChange={(next) => {
					if (next === value) return;
					haptics.select();
					onChange(next);
				}}
				modifiers={[pickerStyle("segmented"), disabledModifier(disabled)]}
				testID={testID}
			>
				{options.map((option) => (
					<Text key={option.value} modifiers={[tag(option.value)]}>
						{option.label}
					</Text>
				))}
			</Picker>
		</InlineHost>
	);
}

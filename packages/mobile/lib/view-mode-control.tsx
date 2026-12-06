import { Platform, StyleSheet, View } from "react-native";
import { SegmentedControl } from "./segmented-control";
import { space } from "./tokens";
import { viewModeLabel, viewModes, type ViewModeControlProps } from "./view-mode-control.types";

export type { ViewMode, ViewModeControlProps } from "./view-mode-control.types";

/**
 * A rendered file's view and its source, as the desktop's Rendered / Source
 * switch: a SwiftUI segmented Picker on iOS, Material 3 segmented buttons on
 * Android (see ./segmented-control). It heads the file, under the header.
 */
export function ViewModeControl({ mode, renderedLabel, onChange }: ViewModeControlProps) {
	return (
		<View style={styles.slot}>
			<SegmentedControl
				label="View"
				onChange={onChange}
				options={viewModes.map((item) => ({ value: item, label: viewModeLabel(item, renderedLabel) }))}
				testID="view-mode"
				value={mode}
				width={Platform.OS === "android" ? 260 : 240}
			/>
		</View>
	);
}

const styles = StyleSheet.create({
	slot: { alignItems: "center", paddingTop: space.xs, paddingBottom: space.sm },
});

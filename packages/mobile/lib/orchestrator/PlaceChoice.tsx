import { Pressable, StyleSheet, Text, View } from "react-native";
import { haptics } from "../haptics";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { radius, space, touchTarget, type } from "../tokens";

const CHIP_HEIGHT = 32;
const HIT_SLOP = { top: (touchTarget - CHIP_HEIGHT) / 2, bottom: (touchTarget - CHIP_HEIGHT) / 2 };

/** Where the new orchestrator goes, when there is more than one place. */
export function PlaceChoice({ places, selected, disabled = false, onSelect }: {
	places: readonly { id: string; label: string }[];
	selected: string;
	disabled?: boolean;
	onSelect(id: string): void;
}) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View testID="new-orchestrator-places" accessibilityRole="radiogroup" style={styles.row}>
			{places.map((place) => {
				const on = place.id === selected;
				return (
					<Pressable
						key={place.id}
						testID={`new-orchestrator-place-${place.id}`}
						accessibilityRole="radio"
						accessibilityState={{ checked: on, disabled }}
						disabled={disabled}
						hitSlop={HIT_SLOP}
						onPress={() => {
							if (on) return;
							haptics.select();
							onSelect(place.id);
						}}
						style={[styles.chip, on && styles.chipOn, disabled && !on && styles.dim]}
					>
						<Text style={[styles.label, on && styles.labelOn]} numberOfLines={1}>{place.label}</Text>
					</Pressable>
				);
			})}
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		row: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
		chip: { justifyContent: "center", maxWidth: "100%", minHeight: CHIP_HEIGHT, paddingHorizontal: space.md, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault },
		chipOn: { backgroundColor: t.bgElevated, borderColor: t.borderStrong },
		dim: { opacity: 0.45 },
		label: { fontFamily: "DMSans_500Medium", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		labelOn: { color: t.textPrimary },
	});

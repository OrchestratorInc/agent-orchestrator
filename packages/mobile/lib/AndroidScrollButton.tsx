import { Pressable, StyleSheet, View } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { usePressFeedback } from "./pressFeedback";
import { useTheme } from "./ThemeProvider";
import { iconSize, radius, space, touchTarget } from "./tokens";

const SIZE = 40;
const TOUCH_PAD = (touchTarget - SIZE) / 2;

export function AndroidScrollButton({ icon, label, onPress }: {
	icon: "jumpToLatest" | "scrollToTop";
	label: string;
	onPress(): void;
}) {
	const t = useTheme();
	const feedback = usePressFeedback("button");
	return (
		<View pointerEvents="box-none" style={[styles.anchor, icon === "jumpToLatest" ? styles.center : styles.corner]}>
			<Pressable
				accessibilityRole="button"
				accessibilityLabel={label}
				onPress={onPress}
				hitSlop={TOUCH_PAD}
				android_ripple={feedback.android_ripple}
				style={[styles.button, { backgroundColor: t.bgElevated }]}
			>
				<AppSymbol name={icon} size={iconSize.xl} color={t.textPrimary} />
			</Pressable>
		</View>
	);
}

const styles = StyleSheet.create({
	anchor: { position: "absolute", alignItems: "center", padding: TOUCH_PAD },
	center: { left: 0, right: 0, bottom: space.sm - TOUCH_PAD },
	corner: { end: space.lg, bottom: space.lg },
	button: { width: SIZE, height: SIZE, borderRadius: radius.md, elevation: 6, alignItems: "center", justifyContent: "center" },
});

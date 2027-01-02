import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { Spinner } from "./Spinner";
import { useTheme } from "./ThemeProvider";
import { fontScaleCap, space, type } from "./tokens";

/** For a screen or section waiting for its first content. Controls keep their own layout. */
export function LoadingState({ label, style }: { label: string; style?: StyleProp<ViewStyle> }) {
	const t = useTheme();
	return (
		<View style={[styles.row, style]}>
			<Spinner accessibilityLabel={label} color={t.textSecondary} />
			<Text accessible={false} importantForAccessibility="no" maxFontSizeMultiplier={fontScaleCap.body} style={[styles.label, { color: t.textSecondary }]}>{label}…</Text>
		</View>
	);
}

const styles = StyleSheet.create({
	row: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, paddingHorizontal: space.lg },
	label: { ...type.subheadline, flexShrink: 1 },
});

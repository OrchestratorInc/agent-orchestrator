import { Pressable, StyleSheet, Text, View } from "react-native";
import { haptics } from "./haptics";
import { Spinner } from "./Spinner";
import { useTheme } from "./ThemeProvider";
import { font, fontScaleCap, iconSize, radius, space, stateOpacity, touchTarget, type } from "./tokens";

/** Keep the action separate from the machine's status and its severity color. */
export function ConnectionRetry({ busy, label, onRetry }: { busy: boolean; label: string; onRetry(): void }) {
	const t = useTheme();
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={busy ? "Checking connection" : label}
			accessibilityState={{ busy, disabled: busy }}
			disabled={busy}
			onPress={() => { haptics.tap(); onRetry(); }}
			style={({ pressed }) => [styles.target, pressed && styles.pressed]}
		>
			<View style={[styles.chip, !busy && { backgroundColor: t.accentTint }]}>
				{busy ? <Spinner size={iconSize.sm} /> : null}
				<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.text, { color: busy ? t.textSecondary : t.accent }]}>
					{busy ? "Checking…" : "Retry"}
				</Text>
			</View>
		</Pressable>
	);
}

const styles = StyleSheet.create({
	target: { minHeight: touchTarget, minWidth: touchTarget, justifyContent: "center" },
	chip: { flexDirection: "row", alignItems: "center", gap: space.xs, paddingVertical: space.xs, paddingHorizontal: space.md, borderRadius: radius.md },
	text: { ...type.footnote, fontFamily: font.semibold, fontWeight: "600", textAlign: "center" },
	pressed: { opacity: stateOpacity.pressed },
});

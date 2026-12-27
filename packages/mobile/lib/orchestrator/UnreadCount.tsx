import { StyleSheet, Text, View } from "react-native";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, radius } from "../tokens";

const HEIGHT = 18;

/** How many replies are unread, as desktop's sidebar badge. */
export function UnreadCount({ label, testID }: { label: string; testID?: string }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View testID={testID} style={styles.badge}>
			<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.count}>{label}</Text>
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		badge: { minWidth: HEIGHT, minHeight: HEIGHT, paddingHorizontal: 5, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, backgroundColor: t.textPrimary },
		count: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", fontSize: 11, lineHeight: 14, color: t.bgBase, fontVariant: ["tabular-nums"] },
	});

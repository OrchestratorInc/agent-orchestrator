import { StyleSheet, Text, View } from "react-native";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { space, type } from "../tokens";

/** Above the first reply that arrived while the reader was away. */
export function NewMessagesLine() {
	const styles = useThemedStyles(makeStyles);
	return (
		<View testID="new-messages" style={styles.row}>
			<View style={styles.line} />
			<Text style={styles.text}>New messages</Text>
			<View style={styles.line} />
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		row: { flexDirection: "row", alignItems: "center", gap: space.md, paddingTop: space.md, paddingBottom: space.xs },
		line: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: t.highlight },
		text: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.highlight, fontSize: type.footnote.fontSize },
	});

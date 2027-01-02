import { Children, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { rowDividerWidth } from "../divider";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { radius, space, type } from "../tokens";

/** A titled group of rows on one surface, as an orchestrator's details list everything it has. */
export function DetailsSection({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	const rows = Children.toArray(children);
	return (
		<View style={styles.root}>
			<View style={styles.head}>
				<Text accessibilityRole="header" style={styles.title}>{title}</Text>
				{count ? <Text style={styles.title}>{count}</Text> : null}
			</View>
			{rows.length ? (
				<View style={styles.group}>
					{rows.map((row, index) => <View key={index} style={index ? styles.divided : undefined}>{row}</View>)}
				</View>
			) : null}
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	root: { gap: space.sm, marginTop: space.sm },
	head: { flexDirection: "row", justifyContent: "space-between", paddingHorizontal: space.md },
	title: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	group: { borderRadius: radius.lg, overflow: "hidden", backgroundColor: t.bgSurface },
	divided: { borderTopWidth: rowDividerWidth, borderTopColor: t.borderSubtle },
});

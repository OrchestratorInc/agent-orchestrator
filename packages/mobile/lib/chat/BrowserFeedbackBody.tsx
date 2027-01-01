import { StyleSheet, Text, View } from "react-native";
import { Feather } from "../icons";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, radius, space, type } from "../tokens";
import type { BrowserFeedback } from "./automationMessages";
import { userMessageSurfaceStyle } from "./chatChrome";

export function BrowserFeedbackBody({ annotations, queued = false }: { annotations: BrowserFeedback; queued?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const shots = annotations.screenshotCount;
	return (
		<View style={[styles.actionStack, queued && styles.queuedFeedback]}>
			<View style={styles.chip}>
				<Feather name="mouse-pointer" size={12} color={t.textTertiary} />
				<Text numberOfLines={1} style={[styles.chipText, { fontFamily: font.regular }]}>{annotations.pageTitle}</Text>
			</View>
			{(queued ? annotations.items.slice(0, 1) : annotations.items).map((item) => (
				<View key={item.number} style={styles.annotation}>
					<Text style={styles.annotationNumber}>{item.number}</Text>
					<Text numberOfLines={queued ? 2 : undefined} style={[styles.userText, styles.shrink, queued && { color: t.textSecondary }]}>
						{item.comment || `${item.changes.length} visual ${item.changes.length === 1 ? "change" : "changes"}`}
						{item.target ? <Text style={styles.muted}>{"  "}{item.target}</Text> : null}
						{item.text ? <Text style={styles.muted}>{"  "}{item.text}</Text> : null}
					</Text>
				</View>
			))}
			{queued && annotations.items.length > 1 ? <Text style={styles.muted}>+{annotations.items.length - 1} more</Text> : null}
			{shots > 0 ? <Text style={styles.muted}>{shots} reference {shots === 1 ? "screenshot" : "screenshots"}</Text> : null}
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	shrink: { flexShrink: 1 },
	muted: { fontFamily: font.regular, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	chip: { alignSelf: "flex-start", maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: space.xxs, borderRadius: radius.xs, backgroundColor: t.bgSubtle, paddingHorizontal: space.xs, paddingVertical: space.hair },
	chipText: { flexShrink: 1, fontFamily: font.mono, color: t.textSecondary, fontSize: type.caption1.fontSize, lineHeight: type.caption1.lineHeight },
	userText: { fontFamily: font.regular, color: userMessageSurfaceStyle(t).foregroundColor, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
	actionStack: { gap: space.xs },
	queuedFeedback: { flex: 1, paddingVertical: space.sm },
	annotation: { flexDirection: "row", alignItems: "baseline", gap: space.sm },
	annotationNumber: { fontFamily: font.regular, color: t.textTertiary, fontSize: type.footnote.fontSize, fontVariant: ["tabular-nums"] },
});

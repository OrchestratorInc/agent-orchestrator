import { useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { AskedQuestion } from "../../../shared/chat/question";
import { AppSymbol } from "../AppSymbol";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, iconSize, space, type } from "../tokens";

/** Past this a question may not fit its two lines on a phone. */
const TWO_LINES = 80;
const TOUCH_SLOP = { top: 12, bottom: 12, left: 8, right: 8 };

const plain = (text: string) => text.replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1").replace(/`|\*\*/g, "");

/** A settled question: a quiet line above its answer, cut to two lines, with the rest and any background a tap away (the desktop's AskedText). */
export function SettledQuestion({ asked }: { asked: AskedQuestion }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	const [open, setOpen] = useState(false);
	const title = plain(asked.title);
	const line = <Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={open ? undefined : 2} style={[styles.text, styles.title]}>{title}</Text>;
	if (!asked.context && title.length <= TWO_LINES && !title.includes("\n")) return line;
	const turned = open && Platform.OS === "android";
	return (
		<View style={styles.whole}>
			<Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ expanded: open }} hitSlop={TOUCH_SLOP} android_ripple={feedback.android_ripple} onPress={() => setOpen(!open)} style={({ pressed }) => [styles.row, pressed && feedback.pressed]}>
				{line}
				<View style={[styles.mark, turned && styles.turned]}><AppSymbol name={open || Platform.OS === "android" ? "chevronDown" : "chevronForward"} size={iconSize.xs} color={t.textTertiary} /></View>
			</Pressable>
			{open && asked.context ? <Text selectable maxFontSizeMultiplier={fontScaleCap.body} style={styles.text}>{plain(asked.context)}</Text> : null}
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	whole: { gap: space.xxs },
	row: { flexDirection: "row", alignItems: "flex-start", gap: space.xs },
	title: { flexShrink: 1 },
	text: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	mark: { height: type.footnote.lineHeight, justifyContent: "center" },
	turned: { transform: [{ rotate: "180deg" }] },
});

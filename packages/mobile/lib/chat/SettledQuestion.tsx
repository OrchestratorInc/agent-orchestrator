import { useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import type { AskedQuestion } from "../../../shared/chat/question";
import { AppSymbol } from "../AppSymbol";
import { usePressFeedback } from "../pressFeedback";
import { useTheme } from "../ThemeProvider";
import { iconSize, space, type } from "../tokens";
import { ChatMarkdown, ChatMarkdownLine } from "./ChatMarkdown";

/** Past this a question may not fit its two lines on a phone. */
const TWO_LINES = 80;
const TOUCH_SLOP = { top: 12, bottom: 12, left: 8, right: 8 };

/** A settled question: a quiet line above its answer, cut to two lines, with the rest and any background a tap away (the desktop's AskedText). */
export function SettledQuestion({ asked }: { asked: AskedQuestion }) {
	const t = useTheme();
	const feedback = usePressFeedback("button");
	const [open, setOpen] = useState(false);
	if (!asked.context && asked.title.length <= TWO_LINES && !asked.title.includes("\n")) return <ChatMarkdown quiet text={asked.title} />;
	const mark = <View style={[styles.mark, open && Platform.OS === "android" && styles.turned]}><AppSymbol name={open || Platform.OS === "android" ? "chevronDown" : "chevronForward"} size={iconSize.xs} color={t.textTertiary} /></View>;
	const toggle = { accessibilityRole: "button", accessibilityState: { expanded: open }, hitSlop: TOUCH_SLOP, android_ripple: feedback.android_ripple, onPress: () => setOpen(!open) } as const;
	if (!open) {
		return (
			<Pressable {...toggle} style={({ pressed }) => [styles.row, pressed && feedback.pressed]}>
				<View style={styles.title}><ChatMarkdownLine text={asked.title} lines={2} /></View>
				{mark}
			</Pressable>
		);
	}
	// Open, only the chevron folds it, so the links in the text take their own taps.
	return (
		<View style={styles.whole}>
			<View style={styles.row}>
				<View style={styles.title}><ChatMarkdown quiet text={asked.title} /></View>
				<Pressable {...toggle} accessibilityLabel="Show less" style={({ pressed }) => pressed && feedback.pressed}>{mark}</Pressable>
			</View>
			{asked.context ? <ChatMarkdown quiet text={asked.context} /> : null}
		</View>
	);
}

const styles = StyleSheet.create({
	whole: { gap: space.xxs },
	row: { flexDirection: "row", alignItems: "flex-start", gap: space.xs },
	title: { flexShrink: 1 },
	mark: { height: type.footnote.lineHeight, justifyContent: "center" },
	turned: { transform: [{ rotate: "180deg" }] },
});

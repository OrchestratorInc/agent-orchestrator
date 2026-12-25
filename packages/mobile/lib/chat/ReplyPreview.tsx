import { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, radius, space, type } from "../tokens";
import { isReplyToYourself, messagePreview } from "./messageReactions";
import { useOrchestratorChat } from "./orchestratorChatContext";

/** The message a reply answers, on two lines: who said it and how it starts. */
export function ReplyPreview({ id, text, onTint = false }: { id?: string; text: string; /** On the person's coloured bubble. */ onTint?: boolean }) {
	const styles = useThemedStyles(makeStyles);
	const { face } = useOrchestratorChat();
	const name = isReplyToYourself(id) ? "You" : face?.name ?? "Orchestrator";
	const preview = useMemo(() => messagePreview(text), [text]);
	return (
		<View accessible accessibilityLabel={`Reply to ${name}: ${preview}`} style={[styles.box, onTint && styles.boxOnTint]} testID="reply-preview">
			<View style={[styles.bar, onTint && styles.barOnTint]} />
			<View style={styles.words}>
				<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.body} style={[styles.name, onTint && styles.onTint]}>{name}</Text>
				<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.body} style={[styles.preview, onTint && styles.previewOnTint]}>{preview}</Text>
			</View>
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	box: { flexDirection: "row", borderRadius: radius.md, borderCurve: "continuous", overflow: "hidden", backgroundColor: t.bgSubtle },
	boxOnTint: { backgroundColor: "rgba(0,0,0,0.18)" },
	bar: { width: 3, backgroundColor: t.accent },
	barOnTint: { backgroundColor: "rgba(255,255,255,0.85)" },
	words: { flexShrink: 1, minWidth: 0, paddingHorizontal: space.md, paddingVertical: space.xs },
	name: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	preview: { ...type.footnote, color: t.textSecondary },
	onTint: { color: "#fff" },
	previewOnTint: { color: "rgba(255,255,255,0.85)" },
});

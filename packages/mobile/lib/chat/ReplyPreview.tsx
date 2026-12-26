import { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { botShades } from "../../../shared/orchestrator/bot-look";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useThemedStyles, useThemeState } from "../ThemeProvider";
import { fontScaleCap, radius, space, type } from "../tokens";
import { isReplyToYourself, messagePreview } from "./messageReactions";
import { useOrchestratorChat } from "./orchestratorChatContext";

/** The message a reply answers: who said it and how it starts. A press leads back to it. */
export function ReplyPreview({ id, text, onTint = false, onPress }: { id?: string; text: string; /** On the person's coloured bubble. */ onTint?: boolean; onPress?(): void }) {
	const styles = useThemedStyles(makeStyles);
	const { scheme } = useThemeState();
	const feedback = usePressFeedback("button");
	const { face } = useOrchestratorChat();
	const name = isReplyToYourself(id) ? "You" : face?.name ?? "Orchestrator";
	const preview = useMemo(() => messagePreview(text), [text]);
	const shades = face && botShades(face.look, scheme);
	const color = onTint ? "#fff" : shades?.[scheme === "dark" ? "top" : "side"];
	return (
		<Pressable
			accessible
			accessibilityRole={onPress ? "button" : undefined}
			accessibilityLabel={`Reply to ${name}: ${preview}`}
			disabled={!onPress}
			onPress={() => { haptics.tap(); onPress?.(); }}
			style={({ pressed }) => [styles.row, pressed && feedback.pressed]}
			testID="reply-preview"
		>
			<View style={[styles.bar, color ? { backgroundColor: color } : null, onTint && styles.barOnTint]} />
			<View style={styles.words}>
				<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.body} style={[styles.name, color ? { color } : null]}>{name}</Text>
				<Text numberOfLines={onTint ? 2 : 1} maxFontSizeMultiplier={fontScaleCap.body} style={[styles.preview, onTint && styles.previewOnTint]}>{preview}</Text>
			</View>
		</Pressable>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	row: { flexDirection: "row", gap: space.sm },
	bar: { width: 2.5, borderRadius: radius.pill, backgroundColor: t.textPrimary },
	barOnTint: { opacity: 0.6 },
	words: { flexShrink: 1, minWidth: 0 },
	name: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	preview: { ...type.footnote, color: t.textSecondary },
	previewOnTint: { color: "#fff" },
});

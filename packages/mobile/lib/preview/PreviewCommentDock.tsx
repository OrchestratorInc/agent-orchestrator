import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { MAX_BROWSER_ANNOTATION_BODY_LENGTH, utf8Length } from "../../../shared/browser/browser-annotations";
import { AppSymbol } from "../AppSymbol";
import { usePressFeedback } from "../pressFeedback";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, iconSize, radius, space, touchTarget, type } from "../tokens";

/** Where a preview comment is typed: in the app, so the previewed page never sees it. */
export function PreviewCommentDock({
	label,
	initialText,
	editing,
	bottomInset,
	onSave,
	onDelete,
	onClose,
}: {
	label: string;
	initialText: string;
	editing: boolean;
	bottomInset: number;
	onSave: (body: string) => void;
	onDelete: () => void;
	onClose: () => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [text, setText] = useState(initialText);
	const keyboardOpen = useKeyboardState((state) => state.isVisible);
	const closeFeedback = usePressFeedback("icon");
	const sendFeedback = usePressFeedback("button", { tone: "onAccent" });
	const body = text.trim();
	const tooLong = utf8Length(body) > MAX_BROWSER_ANNOTATION_BODY_LENGTH;
	const canSave = Boolean(body) && !tooLong;
	const save = () => { if (canSave) onSave(body); };
	return (
		<View style={[styles.dock, { paddingBottom: keyboardOpen ? space.sm : Math.max(bottomInset, space.md) }]}>
			<View style={styles.meta}>
				<AppSymbol name="chat" size={iconSize.sm} color={t.textTertiary} />
				<Text accessibilityRole="header" maxFontSizeMultiplier={fontScaleCap.chrome} numberOfLines={1} style={styles.label}>{label}</Text>
				{editing ? <Pressable accessibilityRole="button" accessibilityLabel="Delete comment" onPress={onDelete} android_ripple={closeFeedback.android_ripple} style={({ pressed }) => [styles.icon, pressed && closeFeedback.pressed]}>
					<AppSymbol name="delete" size={iconSize.md} color={t.textSecondary} />
				</Pressable> : null}
				<Pressable accessibilityRole="button" accessibilityLabel="Close comment" onPress={onClose} android_ripple={closeFeedback.android_ripple} style={({ pressed }) => [styles.icon, pressed && closeFeedback.pressed]}>
					<AppSymbol name="close" size={iconSize.md} color={t.textSecondary} />
				</Pressable>
			</View>
			<View style={[styles.field, tooLong && styles.fieldOver]}>
				<TextInput
					value={text}
					onChangeText={setText}
					multiline
					autoFocus
					maxLength={MAX_BROWSER_ANNOTATION_BODY_LENGTH}
					placeholder="Add a comment…"
					{...textSelectionColors(t)}
					placeholderTextColor={t.textFaint}
					accessibilityLabel="Comment"
					accessibilityHint={tooLong ? "Too long to send. Shorten it." : undefined}
					style={styles.input}
					maxFontSizeMultiplier={fontScaleCap.body}
				/>
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={editing ? "Save comment" : "Add comment"}
					accessibilityState={{ disabled: !canSave }}
					disabled={!canSave}
					onPress={save}
					android_ripple={sendFeedback.android_ripple}
					style={({ pressed }) => [styles.send, !canSave && styles.disabled, pressed && sendFeedback.pressed]}
				>
					<AppSymbol name="send" size={iconSize.md} color={t.onAccent} weight="semibold" />
				</Pressable>
			</View>
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	dock: { paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.xs, backgroundColor: t.bgBase, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: t.borderDefault },
	meta: { flexDirection: "row", alignItems: "center", gap: space.xs },
	label: { flex: 1, fontFamily: "DMSans_500Medium", fontWeight: "500", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	icon: { width: touchTarget, height: touchTarget, marginVertical: -space.sm, alignItems: "center", justifyContent: "center" },
	field: { flexDirection: "row", alignItems: "flex-end", gap: space.sm, paddingLeft: space.md, paddingRight: space.xxs, paddingVertical: space.xxs, borderRadius: radius.xl, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderStrong, backgroundColor: t.bgSurface },
	fieldOver: { borderColor: t.red },
	input: { flex: 1, maxHeight: 160, paddingVertical: space.xs, fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight },
	send: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: t.accent },
	disabled: { opacity: 0.4 },
});

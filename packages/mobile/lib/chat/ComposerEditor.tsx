import { useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, TextInput, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import { KEYBOARD_DOCK_GAP, rootKeyboardPad } from "../session/keyboardInset";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, iconSize, radius, space, touchTarget, type } from "../tokens";
import { COMPOSER_DISC, COMPOSER_FONT_SCALE_CAP } from "./composerStyles";

/**
 * The composer's draft at full screen, for prompts too long to work on in the
 * dock. It edits the same draft: every keystroke goes back to the composer,
 * which keeps saving it and owns the send.
 */
export function ComposerEditor({
	initialText,
	placeholder,
	sendLabel,
	canSendEmpty,
	onChange,
	onCursor,
	onCollapse,
	onSend,
}: {
	initialText: string;
	placeholder: string;
	sendLabel: string;
	canSendEmpty: boolean;
	onChange(text: string): void;
	onCursor(cursor: number): void;
	onCollapse(): void;
	onSend(): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	const iconFeedback = usePressFeedback("icon");
	const sendFeedback = usePressFeedback("button", { tone: "onAccent" });
	const keyboardHeight = useKeyboardState((state) => (state.isVisible ? state.height : 0));
	const [text, setText] = useState(initialText);
	const inputRef = useRef<TextInput>(null);
	const placedCaret = useRef(false);
	const keyboardPad = rootKeyboardPad(Platform.OS === "android" ? "android" : "ios", keyboardHeight, insets.bottom);
	const canSend = Boolean(text.trim()) || canSendEmpty;
	return (
		<View style={[styles.screen, { paddingTop: insets.top, paddingBottom: keyboardPad > 0 ? keyboardPad + KEYBOARD_DOCK_GAP : Math.max(insets.bottom, space.md) }]}>
			<View style={styles.header}>
				<Pressable
					accessibilityRole="button"
					accessibilityLabel="Collapse editor"
					android_ripple={iconFeedback.android_ripple}
					onPress={() => { haptics.tap(); onCollapse(); }}
					style={({ pressed }) => [styles.headerButton, pressed && iconFeedback.pressed]}
				>
					<AppSymbol name="collapsePage" size={iconSize.md} color={t.textSecondary} />
				</Pressable>
			</View>
			<TextInput
				ref={inputRef}
				accessibilityLabel="Message the agent"
				autoFocus
				multiline
				value={text}
				onChangeText={(value) => { setText(value); onChange(value); }}
				onFocus={() => {
					// Open with the caret after the draft, where the dock left off, rather
					// than at the top of a long prompt.
					if (placedCaret.current) return;
					placedCaret.current = true;
					inputRef.current?.setSelection(initialText.length, initialText.length);
					onCursor(initialText.length);
				}}
				onSelectionChange={(event) => onCursor(event.nativeEvent.selection.start)}
				placeholder={placeholder}
				placeholderTextColor={t.textFaint}
				maxFontSizeMultiplier={COMPOSER_FONT_SCALE_CAP}
				{...textSelectionColors(t)}
				style={styles.input}
				maxLength={40_000}
			/>
			<View style={styles.footer}>
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={sendLabel}
					accessibilityState={{ disabled: !canSend }}
					disabled={!canSend}
					android_ripple={sendFeedback.android_ripple}
					onPress={onSend}
					style={({ pressed }) => [styles.sendTarget, pressed && sendFeedback.pressed, !canSend && styles.inactive]}
				>
					<View style={styles.sendDisc}><AppSymbol name="send" size={iconSize.sm} weight="bold" color={t.onAccent} /></View>
				</Pressable>
			</View>
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase, paddingHorizontal: space.md },
	header: { minHeight: touchTarget + space.xs * 2, flexDirection: "row", alignItems: "center", justifyContent: "flex-end" },
	headerButton: { width: touchTarget, height: touchTarget, borderRadius: radius.pill, overflow: "hidden", alignItems: "center", justifyContent: "center" },
	// The dock's field, given the page: the same face and size, so the draft reads
	// the same in both places.
	input: { flex: 1, fontFamily: font.regular, color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, paddingHorizontal: space.xs, paddingTop: space.xs, paddingBottom: space.md, textAlignVertical: "top" },
	footer: { flexDirection: "row", justifyContent: "flex-end", paddingTop: space.xs },
	sendTarget: { width: touchTarget, height: touchTarget, borderRadius: radius.pill, overflow: "hidden", alignItems: "center", justifyContent: "center" },
	sendDisc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: t.accent },
	inactive: { opacity: 0.4 },
});

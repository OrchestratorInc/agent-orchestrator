import { useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, TextInput, useWindowDimensions, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import { KEYBOARD_DOCK_GAP } from "../session/keyboardInset";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, iconSize, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import { fieldLinesHeight } from "./composerLayout";
import { COMPOSER_CORNER_COLUMN, COMPOSER_DISC, COMPOSER_FONT_SCALE_CAP, COMPOSER_LINE_HEIGHT, COMPOSER_OPEN_FIELD_INSET, COMPOSER_RADIUS } from "./composerStyles";

const ANDROID_TEXT_DROP = Platform.OS === "android" ? space.hair : 0;
// The draft's inset from the card's top and bottom, as the dock field's
// padding sets it; Android sets DM Sans high in its line, so it starts lower.
const FIELD_TOP = space.md + ANDROID_TEXT_DROP;
const FIELD_BOTTOM = space.md - ANDROID_TEXT_DROP;

/**
 * The composer's draft at full screen, for prompts too long to work on in the
 * dock. It is the dock's pill grown to the page: the same card, the draft at
 * the same width so it wraps the same, collapse where expand was and send where
 * send was. It edits the same draft: every keystroke goes back to the composer,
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
	const { fontScale } = useWindowDimensions();
	const iconFeedback = usePressFeedback("icon");
	const sendFeedback = usePressFeedback("button", { tone: "onAccent" });
	// The keyboard's full height on both platforms, navigation bar included, as
	// the chat's dock reads it: the card stops the dock's gap above it.
	const keyboardHeight = useKeyboardState((state) => (state.isVisible ? state.height : 0));
	const [text, setText] = useState(initialText);
	const [fieldRoom, setFieldRoom] = useState(0);
	const inputRef = useRef<TextInput>(null);
	const placedCaret = useRef(false);
	const canSend = Boolean(text.trim()) || canSendEmpty;
	// The field is whole lines tall and scrolls inside its own edges, so the
	// first and last lines in view are never cut through.
	const lineHeight = COMPOSER_LINE_HEIGHT * Math.min(Math.max(fontScale || 1, 1), COMPOSER_FONT_SCALE_CAP);
	const fieldHeight = fieldRoom > 0 ? fieldLinesHeight(fieldRoom, lineHeight) : undefined;
	return (
		<View style={[styles.screen, { paddingTop: insets.top + space.xs, paddingBottom: keyboardHeight > 0 ? keyboardHeight + KEYBOARD_DOCK_GAP : Math.max(insets.bottom, space.sm) }]}>
			<View style={styles.card}>
				{/* The padding around the draft still focuses it, as the dock's does. */}
				<Pressable
					accessible={false}
					onPress={() => inputRef.current?.focus()}
					onLayout={(event) => setFieldRoom(Math.max(0, event.nativeEvent.layout.height - FIELD_TOP - FIELD_BOTTOM))}
					style={styles.fieldBox}
				>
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
						style={[styles.input, fieldHeight === undefined ? styles.inputUnmeasured : { height: fieldHeight }]}
						maxLength={40_000}
					/>
				</Pressable>
				<Pressable
					accessibilityRole="button"
					accessibilityLabel="Collapse editor"
					android_ripple={iconFeedback.android_ripple}
					onPress={() => { haptics.tap(); onCollapse(); }}
					style={({ pressed }) => [styles.corner, styles.cornerTop, pressed && iconFeedback.pressed]}
				>
					<AppSymbol name="collapsePage" size={iconSize.sm} color={t.textSecondary} />
				</Pressable>
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={sendLabel}
					accessibilityState={{ disabled: !canSend }}
					disabled={!canSend}
					android_ripple={sendFeedback.android_ripple}
					onPress={onSend}
					style={({ pressed }) => [styles.corner, styles.cornerBottom, pressed && sendFeedback.pressed, !canSend && styles.inactive]}
				>
					<View style={styles.sendDisc}><AppSymbol name="send" size={iconSize.sm} weight="bold" color={t.onAccent} /></View>
				</Pressable>
			</View>
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	// The dock's gutter, so the card lines up with the pill it grew from.
	screen: { flex: 1, backgroundColor: t.bgBase, paddingHorizontal: space.sm },
	card: { flex: 1, padding: space.xs, backgroundColor: t.bgElevated, borderRadius: COMPOSER_RADIUS, borderCurve: "continuous" },
	// The draft between the card's rounded corner and the controls' column, its
	// first line level with collapse, as the dock's is with expand.
	fieldBox: { flex: 1, paddingLeft: COMPOSER_OPEN_FIELD_INSET, paddingRight: COMPOSER_CORNER_COLUMN, paddingTop: FIELD_TOP, paddingBottom: FIELD_BOTTOM },
	// The dock's field, given the page: the same face and size. No padding of its
	// own, so it scrolls inside its edges rather than through its padding.
	input: { fontFamily: font.regular, color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: COMPOSER_LINE_HEIGHT, padding: 0, textAlignVertical: "top" },
	inputUnmeasured: { flex: 1 },
	corner: { position: "absolute", right: space.xs, width: touchTarget, height: touchTarget, borderRadius: radius.pill, overflow: "hidden", alignItems: "center", justifyContent: "center" },
	cornerTop: { top: space.xs },
	cornerBottom: { bottom: space.xs },
	sendDisc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: t.accent },
	inactive: { opacity: stateOpacity.disabled },
});

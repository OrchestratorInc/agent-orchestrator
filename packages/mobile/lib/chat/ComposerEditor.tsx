import { useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, TextInput, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useSharedValue, withTiming, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import { KEYBOARD_DOCK_GAP } from "../session/keyboardInset";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, iconSize, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import { hiddenEdges } from "./composerLayout";
import { COMPOSER_CORNER_COLUMN, COMPOSER_DISC, COMPOSER_FONT_SCALE_CAP, COMPOSER_LINE_HEIGHT, COMPOSER_OPEN_FIELD_INSET, COMPOSER_RADIUS } from "./composerStyles";

const ANDROID_TEXT_DROP = Platform.OS === "android" ? space.hair : 0;
/** The card's own inset, as the dock's pill keeps around its field and controls. */
const CARD_INSET = space.xs;
// The draft's inset from the card's edges, as the dock field sits in the pill:
// the same first line, the same line width. Android sets DM Sans high in its
// line, so there it starts lower.
const TEXT_TOP = CARD_INSET + space.md + ANDROID_TEXT_DROP;
const TEXT_BOTTOM = CARD_INSET + space.md - ANDROID_TEXT_DROP;
/**
 * The fade at an edge with more of the draft past it: the card's colour over
 * its margin, easing off a short way into the draft, so a line cut at the
 * draft's edge softens there instead of ending on a hard line. Short, so the
 * line being typed, kept just inside that edge, stays readable.
 */
const FADE_INTO_DRAFT = 10;
const FADE_HEIGHT = TEXT_TOP + FADE_INTO_DRAFT;
const FADE_SOLID = TEXT_TOP / FADE_HEIGHT;
const FADE_MS = 150;

/**
 * The composer's draft at full screen, for prompts too long to work on in the
 * dock. It is the dock's pill grown to the page: the same card, the draft at
 * the same width so it wraps the same, collapse where expand was and send where
 * send was. It edits the same draft: every keystroke goes back to the composer,
 * which keeps saving it and owns the send.
 *
 * The draft scrolls the card's full height, between margins the dock field's
 * padding sets, with no padding of its own: iOS scrolls a field's padding with
 * its text, which left lines resting in it, cut by the card's edge. At an edge
 * with more of the draft past it, the draft fades out instead of being cut.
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
	// The keyboard's full height on both platforms, navigation bar included, as
	// the chat's dock reads it: the card stops the dock's gap above it.
	const keyboardHeight = useKeyboardState((state) => (state.isVisible ? state.height : 0));
	const [text, setText] = useState(initialText);
	const inputRef = useRef<TextInput>(null);
	const placedCaret = useRef(false);
	const canSend = Boolean(text.trim()) || canSendEmpty;
	// Where the draft sits in its scroll, kept out of state: a scroll only ever
	// turns a fade on or off.
	const scroll = useRef({ offset: 0, content: 0, view: 0, above: false, below: false });
	const fadeAbove = useSharedValue(0);
	const fadeBelow = useSharedValue(0);
	const showEdges = () => {
		const now = scroll.current;
		const edges = hiddenEdges(now.offset, now.content, now.view, space.hair);
		if (edges.above !== now.above) fadeAbove.value = withTiming(edges.above ? 1 : 0, { duration: FADE_MS });
		if (edges.below !== now.below) fadeBelow.value = withTiming(edges.below ? 1 : 0, { duration: FADE_MS });
		now.above = edges.above;
		now.below = edges.below;
	};
	return (
		<View style={[styles.screen, { paddingTop: insets.top + space.xs, paddingBottom: keyboardHeight > 0 ? keyboardHeight + KEYBOARD_DOCK_GAP : Math.max(insets.bottom, space.sm) }]}>
			{/* A tap in the card's margins still lands in the draft. */}
			<Pressable accessible={false} onPress={() => inputRef.current?.focus()} style={styles.card}>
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
					onScroll={(event) => {
						// iOS sends the sizes with every scroll; Android sends only the offset.
						const { contentOffset, contentSize } = event.nativeEvent as typeof event.nativeEvent & { contentSize?: { height: number } };
						scroll.current.offset = contentOffset.y;
						if (contentSize && contentSize.height > 0) scroll.current.content = contentSize.height;
						showEdges();
					}}
					onContentSizeChange={(event) => { scroll.current.content = event.nativeEvent.contentSize.height; showEdges(); }}
					onLayout={(event) => { scroll.current.view = event.nativeEvent.layout.height; showEdges(); }}
					placeholder={placeholder}
					placeholderTextColor={t.textFaint}
					maxFontSizeMultiplier={COMPOSER_FONT_SCALE_CAP}
					{...textSelectionColors(t)}
					style={styles.input}
					maxLength={40_000}
				/>
				<EdgeFade edge="top" color={t.bgElevated} shown={fadeAbove} />
				<EdgeFade edge="bottom" color={t.bgElevated} shown={fadeBelow} />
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
			</Pressable>
		</View>
	);
}

/** The card's colour over one edge of the draft, while more of it lies past that edge. */
function EdgeFade({ edge, color, shown }: { edge: "top" | "bottom"; color: string; shown: SharedValue<number> }) {
	const opacity = useAnimatedStyle(() => ({ opacity: shown.value }));
	const top = edge === "top";
	return (
		<Animated.View pointerEvents="none" style={[fadeStyles.fade, top ? fadeStyles.top : fadeStyles.bottom, opacity]}>
			<Svg width="100%" height="100%" preserveAspectRatio="none">
				<Defs>
					<LinearGradient id={`editorFade-${edge}`} x1="0" y1={top ? "0" : "1"} x2="0" y2={top ? "1" : "0"}>
						<Stop offset="0" stopColor={color} stopOpacity={1} />
						<Stop offset={FADE_SOLID} stopColor={color} stopOpacity={1} />
						<Stop offset="1" stopColor={color} stopOpacity={0} />
					</LinearGradient>
				</Defs>
				<Rect x="0" y="0" width="100%" height="100%" fill={`url(#editorFade-${edge})`} />
			</Svg>
		</Animated.View>
	);
}

const fadeStyles = StyleSheet.create({
	// Clear of the controls' column, which keeps its buttons over the card.
	fade: { position: "absolute", left: 0, right: COMPOSER_CORNER_COLUMN + CARD_INSET, height: FADE_HEIGHT },
	top: { top: 0 },
	bottom: { bottom: 0 },
});

const makeStyles = (t: Theme) => StyleSheet.create({
	// The dock's gutter, so the card lines up with the pill it grew from.
	screen: { flex: 1, backgroundColor: t.bgBase, paddingHorizontal: space.sm },
	// Clipped to its corners, so the draft and its fades scroll inside the card.
	card: { flex: 1, backgroundColor: t.bgElevated, borderRadius: COMPOSER_RADIUS, borderCurve: "continuous", overflow: "hidden" },
	// The draft keeps the dock field's insets, clear of the controls' column on
	// the right; its scroll bar runs at the card's edge, short of its corners.
	input: {
		flex: 1,
		marginTop: TEXT_TOP,
		marginBottom: TEXT_BOTTOM,
		fontFamily: font.regular,
		color: t.textPrimary,
		fontSize: type.subheadline.fontSize,
		lineHeight: COMPOSER_LINE_HEIGHT,
		paddingTop: 0,
		paddingBottom: 0,
		paddingLeft: CARD_INSET + COMPOSER_OPEN_FIELD_INSET,
		paddingRight: CARD_INSET + COMPOSER_CORNER_COLUMN,
		textAlignVertical: "top",
	},
	corner: { position: "absolute", right: CARD_INSET, width: touchTarget, height: touchTarget, borderRadius: radius.pill, overflow: "hidden", alignItems: "center", justifyContent: "center" },
	cornerTop: { top: CARD_INSET },
	cornerBottom: { bottom: CARD_INSET },
	sendDisc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: t.accent },
	inactive: { opacity: stateOpacity.disabled },
});

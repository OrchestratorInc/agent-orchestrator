import { useEffect, useRef, useState } from "react";
import { BackHandler, Platform, Pressable, StyleSheet, TextInput, View, type TextInputInstance } from "react-native";
import { KeyboardController, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { Easing, interpolate, useAnimatedStyle, useDerivedValue, useReducedMotion, useSharedValue, withDelay, withTiming, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";
import { AppSymbol } from "../AppSymbol";
import { rowDividerWidth } from "../divider";
import { haptics } from "../haptics";
import { NO_SIDE_INSETS } from "../layoutMetrics";
import { useDuoWindowInsets } from "../LayoutMetricsProvider";
import { usePressFeedback } from "../pressFeedback";
import { KEYBOARD_DOCK_GAP } from "../session/keyboardInset";
import { withSteadyTiming } from "../steadyTiming";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, iconSize, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import { ComposerGlass, composerGlassSupported } from "./composer-glass";
import { composerDraftFromComposer, hiddenEdges } from "./composerLayout";
import { COMPOSER_CORNER_COLUMN, COMPOSER_DISC, COMPOSER_FONT_SCALE_CAP, COMPOSER_LINE_HEIGHT, COMPOSER_OPEN_FIELD_INSET, COMPOSER_RADIUS } from "./composerStyles";
import { COMPOSER_MAX_CHARS } from "./longPaste";
import { useSettledField } from "./useSettledField";

/** Where the composer's pill sits, in window points. */
export type ComposerFrame = { x: number; y: number; width: number; height: number };

/**
 * One opening of the full-screen editor from the composer. The editor writes
 * every change straight back to the composer, so the draft, its saving and its
 * send all stay the composer's own.
 */
export type ComposerEditorOpening = {
	/** The pill the editor grows out of; null when it could not be measured. */
	origin: ComposerFrame | null;
	/** The pill's frame now, to collapse back into: the draft may have changed its height. */
	measureOrigin(): Promise<ComposerFrame | null>;
	/** Hands the keyboard back to the composer's field, its caret at `cursor`. */
	focusComposer(cursor: number): void;
	/** The composer's field had the keyboard: the editor takes it over. */
	typing: boolean;
	initialText: string;
	placeholder: string;
	/** What the field is, read out as it takes focus: the composer field's own name. */
	fieldLabel: string;
	sendLabel: string;
	onChange(text: string): void;
	/** The editor's caret moved, so the draft's caret stays current while it is open. */
	onCursor(cursor: number): void;
	onSend(): void;
	/** The editor is gone without sending; `cursor` is where its caret last was. */
	onClosed(cursor: number): void;
};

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
 * The card growing out of the pill and back: one curve both ways, quick to
 * leave and slow to land, so the card settles into place rather than stopping.
 */
const MORPH_EASING = Easing.bezier(0.2, 0, 0, 1);
const OPEN_MS = 360;
const CLOSE_MS = 300;
// The fades run on their own clocks rather than along the morph: its curve
// covers most of the way in the first few frames, which cut the draft in and
// out in a single frame.
//
// The card's fill takes over from the pill at the pill's own size, briefly,
// so it is solid the whole way out. On the way back it stays solid until it
// is nearly the pill again (the last LAND_FADE of the morph, which its slow
// landing stretches out), and only then gives way to the pill.
const FILL_MS = 90;
const LAND_FADE = 0.08;
// The page behind dims as the card grows and clears as it shrinks.
const BACKDROP_IN_MS = 220;
// The draft and controls show once the card has most of its size, and go
// first on the way back, before the card starts to shrink much.
const CONTENT_DELAY_MS = 110;
const CONTENT_IN_MS = 200;
const CONTENT_OUT_MS = 90;
/** How long the card waits for a draft being typed to take the keyboard before it grows anyway. */
const FOCUS_WAIT_MS = 250;

/**
 * The composer's draft at full screen, for prompts too long to work on in the
 * dock. It is the dock's pill grown to the page: the same card, the draft at
 * the same width so it wraps the same, collapse where expand was and send where
 * send was. It edits the same draft: every keystroke goes back to the composer,
 * which keeps saving it and owns the send.
 *
 * It opens by growing out of the pill, from the pill's own frame, and closes by
 * shrinking back into it, so the composer is what grows rather than a new page
 * sliding over it.
 *
 * The draft scrolls the card's full height, between margins the dock field's
 * padding sets, with no padding of its own: iOS scrolls a field's padding with
 * its text, which left lines resting in it, cut by the card's edge. At an edge
 * with more of the draft past it, the draft fades out instead of being cut.
 */
export function ComposerEditor({
	initialText,
	placeholder,
	fieldLabel,
	sendLabel,
	canSendEmpty,
	sendBlocked,
	liveText,
	origin,
	measureOrigin,
	focusComposer,
	typing,
	onChange,
	onCursor,
	onSend,
	onDismissed,
}: {
	initialText: string;
	placeholder: string;
	fieldLabel: string;
	sendLabel: string;
	canSendEmpty: boolean;
	/** The composer cannot send right now (one is going out, the draft is still loading): Send waits, Collapse does not. */
	sendBlocked: boolean;
	/** The composer's draft now, which can change under the editor (cleared after a retried send lands, a discarded send given back). */
	liveText: string;
	/** The pill it grows out of, in window points; null to just fade in. */
	origin: ComposerFrame | null;
	measureOrigin(): Promise<ComposerFrame | null>;
	focusComposer(cursor: number): void;
	/**
	 * The composer's field had the keyboard: the draft takes it over, so it
	 * stays up. Otherwise it stays down, as it was, till the draft is tapped:
	 * raising it with the card stalled the card's first frames.
	 */
	typing: boolean;
	onChange(text: string): void;
	onCursor(cursor: number): void;
	onSend(): void;
	/** It has shrunk back into the pill and can go. */
	onDismissed(): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	const iconFeedback = usePressFeedback("icon");
	const sendFeedback = usePressFeedback("button", { tone: "onAccent" });
	const reduceMotion = useReducedMotion();
	// The keyboard's full height on both platforms, navigation bar included, as
	// the chat's dock reads it, frame by frame as it moves: the card stops the
	// dock's gap above it and rides up with a keyboard rising while it grows.
	const keyboard = useReanimatedKeyboardAnimation();
	const [text, setText] = useState(initialText);
	// The draft is typed here and reaches the composer a render later, so its own
	// keystrokes come back as `liveText` behind the field. Those are ignored; any
	// other draft the composer holds is a change from outside, and the editor
	// shows it. (Driving the field from `liveText` alone would lag the typing.)
	const sentText = useRef<string[]>([]);
	useEffect(() => {
		// Closing, the card keeps the draft it is folding away: a send clears the
		// composer's at once, which showed the placeholder as the card shrank.
		if (closing.current) return;
		const next = composerDraftFromComposer(sentText.current, liveText);
		sentText.current = next.sent;
		if (next.take && liveText !== text) setText(liveText);
	}, [liveText]); // eslint-disable-line react-hooks/exhaustive-deps -- only when the composer's draft moves
	const inputRef = useRef<TextInputInstance>(null);
	const { settle, blurred } = useSettledField(inputRef);
	// Only a draft that takes the keyboard over opens with the caret placed: a
	// tap into it puts the caret where it lands.
	const placedCaret = useRef(!typing);
	const cursor = useRef(initialText.length);
	const canSend = !sendBlocked && (Boolean(text.trim()) || canSendEmpty);

	// The page it fills, from its own layout, and the card's place on it.
	const [page, setPage] = useState<{ width: number; height: number } | null>(null);
	const cardTop = insets.top + space.xs;
	const restBottom = Math.max(insets.bottom, space.sm);
	// Drawn over the window, outside the page's own Duo inset.
	const side = useDuoWindowInsets() ?? NO_SIDE_INSETS;
	const cardLeft = side.left + space.sm;
	const cardRight = side.right + space.sm;
	const cardBottom = useDerivedValue(() => Math.max(restBottom, -keyboard.height.value + KEYBOARD_DOCK_GAP));
	// The pill's edges as distances from the page's, to grow from and shrink to.
	const pillTop = useSharedValue(cardTop);
	const pillBottom = useSharedValue(restBottom);
	const pillLeft = useSharedValue<number>(cardLeft);
	const pillRight = useSharedValue<number>(cardRight);
	// Where the card's own bottom was when the pill was measured. The dock rides
	// the keyboard as the card's bottom does, so a keyboard rising (or falling)
	// as it grows or shrinks moves the pill by as much: its frame follows.
	const heldAt = useSharedValue(restBottom);
	const morph = useSharedValue(0);
	const fill = useSharedValue(0);
	const veil = useSharedValue(0);
	const drawn = useSharedValue(0);
	const opened = useRef(false);
	const closing = useRef(false);
	const holdPill = (frame: ComposerFrame | null, size: { width: number; height: number }) => {
		heldAt.value = cardBottom.value;
		if (!frame) {
			pillTop.value = cardTop;
			pillBottom.value = cardBottom.value;
			pillLeft.value = cardLeft;
			pillRight.value = cardRight;
			return;
		}
		pillTop.value = frame.y;
		pillBottom.value = size.height - frame.y - frame.height;
		pillLeft.value = frame.x;
		pillRight.value = size.width - frame.x - frame.width;
	};
	// It is on screen as soon as it mounts, over the page, so it grows from its
	// first layout. A draft being typed first takes the keyboard from the
	// composer's field, so it never drops: taking it holds up the UI thread a
	// moment, which spent in the card's first frames made it jump most of the
	// way at once, so it grows once the draft has it (or FOCUS_WAIT_MS, should
	// the focus not be reported).
	const ready = useRef<{ size: { width: number; height: number } | null; focused: boolean }>({ size: null, focused: !typing });
	const growWhenReady = () => {
		const { size, focused } = ready.current;
		if (size && focused) grow(size);
	};
	useEffect(() => {
		if (!typing) return;
		inputRef.current?.focus();
		const timer = setTimeout(() => {
			ready.current.focused = true;
			growWhenReady();
		}, FOCUS_WAIT_MS);
		return () => clearTimeout(timer);
	}, [typing]); // eslint-disable-line react-hooks/exhaustive-deps -- once, as it mounts
	const grow = (size: { width: number; height: number }) => {
		// A close can start before the grow does (back or Collapse while the draft
		// is still taking the keyboard): growing then would cancel the shrink, and
		// the card would stay up with every way out already spent.
		if (opened.current || closing.current) return;
		opened.current = true;
		holdPill(origin, size);
		const time = (ms: number) => (reduceMotion ? 0 : ms);
		morph.value = withTiming(1, { duration: time(OPEN_MS), easing: MORPH_EASING });
		fill.value = withTiming(1, { duration: time(FILL_MS) });
		veil.value = withTiming(1, { duration: time(BACKDROP_IN_MS) });
		drawn.value = withDelay(time(CONTENT_DELAY_MS), withTiming(1, { duration: time(CONTENT_IN_MS) }));
	};

	const close = (send: boolean, back = false) => {
		if (closing.current || (send && !canSend)) return;
		closing.current = true;
		haptics.tap();
		// Typing carries on in the composer: hand it the keyboard once the card has
		// landed (at the tap, the handover stalled the shrink's first frames on iOS),
		// the card's field holding it till then. Android's back
		// key hides the keyboard but leaves the field focused: that is not typing.
		// Nor is the back key that collapses the card: it reaches the card once
		// the keyboard is down, though the keyboard can still read as up when the
		// press that hid it arrives too (seen once in five on an emulator), and
		// taking it for typing put the keyboard straight back up.
		// A send ends the typing, as the composer's own Send does: the keyboard
		// goes down, and the composer's field, clearing for the send, keeps no caret.
		const typing = !send && !back && (inputRef.current?.isFocused() ?? false) && (Platform.OS !== "android" || KeyboardController.isVisible());
		if (send) settle(() => { onSend(); leave(typing); });
		else leave(typing);
	};
	const leave = (typing: boolean) => {
		drawn.value = withSteadyTiming(0, { duration: reduceMotion ? 0 : CONTENT_OUT_MS });
		const landed = () => {
			if (typing) focusComposer(cursor.current);
			onDismissed();
		};
		const shrink = (frame: ComposerFrame | null) => {
			if (page) holdPill(frame, page);
			veil.value = withSteadyTiming(0, { duration: reduceMotion ? 0 : CLOSE_MS });
			morph.value = withSteadyTiming(0, { duration: reduceMotion ? 0 : CLOSE_MS, easing: MORPH_EASING }, (finished) => {
				"worklet";
				if (finished) scheduleOnRN(landed);
			});
		};
		// A frame for the composer to take the edited draft before its pill is measured.
		requestAnimationFrame(() => { void measureOrigin().then(shrink, () => shrink(null)); });
	};

	// Android's back collapses it, the same way.
	useEffect(() => {
		const sub = BackHandler.addEventListener("hardwareBackPress", () => { close(false, true); return true; });
		return () => sub.remove();
	});

	const surface = useAnimatedStyle(() => {
		const lift = cardBottom.value - heldAt.value;
		return {
			top: interpolate(morph.value, [0, 1], [pillTop.value - lift, cardTop]),
			bottom: interpolate(morph.value, [0, 1], [pillBottom.value + lift, cardBottom.value]),
			left: interpolate(morph.value, [0, 1], [pillLeft.value, cardLeft]),
			right: interpolate(morph.value, [0, 1], [pillRight.value, cardRight]),
			opacity: fill.value * interpolate(morph.value, [0, LAND_FADE], [0, 1], "clamp"),
		};
	});
	const backdrop = useAnimatedStyle(() => ({ opacity: veil.value }));
	const content = useAnimatedStyle(() => ({ bottom: cardBottom.value, opacity: drawn.value }));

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
		<View
			style={styles.page}
			onLayout={(event) => {
				const { width, height } = event.nativeEvent.layout;
				setPage({ width, height });
				ready.current.size = { width, height };
				growWhenReady();
			}}
		>
			<Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.backdrop, backdrop]} />
			<Animated.View pointerEvents="none" style={[styles.surface, surface]}>
				{CARD_GLASS ? <ComposerGlass radius={COMPOSER_RADIUS} /> : null}
			</Animated.View>
			{/* The draft and its controls stay at the card's full size throughout,
			    so nothing lays out again while the card grows; they show once it
			    is nearly there. A tap in the card's margins lands in the draft. */}
			<Animated.View pointerEvents={page ? "box-none" : "none"} style={[styles.card, { top: cardTop, left: cardLeft, right: cardRight }, content]}>
				<Pressable accessible={false} onPress={() => inputRef.current?.focus()} style={styles.cardPress}>
					<TextInput
						ref={inputRef}
						accessibilityLabel={fieldLabel}
						multiline
						value={text}
						onChangeText={(value) => { sentText.current.push(value); setText(value); onChange(value); }}
						onFocus={() => {
							ready.current.focused = true;
							growWhenReady();
							// Open with the caret after the draft, where the dock left off, rather
							// than at the top of a long prompt.
							if (placedCaret.current) return;
							placedCaret.current = true;
							inputRef.current?.setSelection(initialText.length, initialText.length);
							cursor.current = initialText.length;
							onCursor(initialText.length);
						}}
						onBlur={blurred}
						onSelectionChange={(event) => { cursor.current = event.nativeEvent.selection.start; onCursor(cursor.current); }}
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
						placeholderTextColor={t.textTertiary}
						maxFontSizeMultiplier={COMPOSER_FONT_SCALE_CAP}
						{...textSelectionColors(t)}
						style={styles.input}
						maxLength={COMPOSER_MAX_CHARS}
					/>
					{CARD_GLASS ? null : <EdgeFade edge="top" color={cardFill(t)} shown={fadeAbove} />}
					{CARD_GLASS ? null : <EdgeFade edge="bottom" color={cardFill(t)} shown={fadeBelow} />}
					<Pressable
						accessibilityRole="button"
						accessibilityLabel="Collapse editor"
						android_ripple={iconFeedback.android_ripple}
						onPress={() => close(false)}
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
						onPress={() => close(true)}
						style={({ pressed }) => [styles.corner, styles.cornerBottom, pressed && sendFeedback.pressed, !canSend && styles.inactive]}
					>
						<View style={styles.sendDisc}><AppSymbol name="send" size={iconSize.sm} weight="bold" color={t.onAccent} /></View>
					</Pressable>
				</Pressable>
			</Animated.View>
		</View>
	);
}

/**
 * One opening of the editor from the composer, wherever it is drawn. However
 * it leaves (collapse, back, send), the composer learns once, with the caret
 * where it was left.
 */
export function ComposerEditorHost({ editor, sendBlocked, text, canSendEmpty, onDismissed }: {
	editor: ComposerEditorOpening;
	/** Live from the composer, unlike the rest of the opening, as are the two below. */
	sendBlocked: boolean;
	/** The composer's draft. */
	text: string;
	/** Quotes or attachments go with it, so an empty text can still be sent. */
	canSendEmpty: boolean;
	onDismissed(): void;
}) {
	const cursor = useRef(editor.initialText.length);
	// Once sent, the editor's caret is no longer the draft's: the composer clears
	// the sent draft and its caret with it.
	const sent = useRef(false);
	useEffect(() => () => { if (!sent.current) editor.onClosed(cursor.current); }, [editor]);
	return <ComposerEditor
		initialText={editor.initialText}
		placeholder={editor.placeholder}
		fieldLabel={editor.fieldLabel}
		sendLabel={editor.sendLabel}
		canSendEmpty={canSendEmpty}
		sendBlocked={sendBlocked}
		liveText={text}
		origin={editor.origin}
		measureOrigin={editor.measureOrigin}
		focusComposer={editor.focusComposer}
		typing={editor.typing}
		onChange={editor.onChange}
		onCursor={(value) => { cursor.current = value; if (!sent.current) editor.onCursor(value); }}
		onSend={() => { sent.current = true; editor.onSend(); }}
		onDismissed={onDismissed}
	/>;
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

/**
 * The card is the composer it grew from, in the composer's own face. Android's
 * composer is a sheet a step off the page with a hairline rim (see
 * composer-glass.android); grown into a grey card instead, it changed material
 * as it opened. On iOS 26 the composer is Liquid Glass, and so is the card: a
 * flat fill there turned the glass pill into a near-black slab in dark mode.
 * Glass has no single colour for the edge fades to blend into, so the draft
 * is clipped at the card's edge instead, as the glass composer's own field is.
 * Before iOS 26 the composer, and so the card, is the elevated fill.
 */
const CARD_RIMMED = Platform.OS === "android";
const CARD_GLASS = Platform.OS === "ios" && composerGlassSupported;
const cardFill = (t: Theme) => (CARD_RIMMED ? t.bgSurface : t.bgElevated);

const makeStyles = (t: Theme) => StyleSheet.create({
	// Transparent: the conversation stays behind it until the backdrop covers it.
	page: { flex: 1 },
	backdrop: { backgroundColor: t.bgBase },
	// The card's face, which grows out of the pill: the pill's corner all the way,
	// so it reads as the same shape getting taller.
	surface: {
		position: "absolute",
		backgroundColor: CARD_GLASS ? "transparent" : cardFill(t),
		borderRadius: COMPOSER_RADIUS,
		borderCurve: "continuous",
		...(CARD_RIMMED ? { borderWidth: rowDividerWidth, borderColor: t.borderDefault } : null),
	},
	// The dock's gutter, so the card lines up with the pill it grew from. Clipped
	// to its corners, so the draft and its fades scroll inside the card, and held
	// inside the rim, so the fades never paint over it.
	card: {
		position: "absolute",
		borderRadius: COMPOSER_RADIUS,
		borderCurve: "continuous",
		overflow: "hidden",
		...(CARD_RIMMED ? { borderWidth: rowDividerWidth, borderColor: "transparent" } : null),
	},
	cardPress: { flex: 1 },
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

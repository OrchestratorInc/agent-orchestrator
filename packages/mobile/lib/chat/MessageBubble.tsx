import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Keyboard, Pressable, StyleSheet, Text, View, type StyleProp, type ViewInstance, type ViewStyle } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { interpolate, LayoutAnimationConfig, useAnimatedStyle, useSharedValue, withDelay, withSequence, withSpring, withTiming, ZoomIn, ZoomOut, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { duration, iconSize, radius, space, spring } from "../tokens";
import { useMountedCallback } from "../useMountedCallback";
import { useReducedMotion } from "../useReducedMotion";
import { BubbleTextContext } from "./bubbleText";
import { MessageActionsContext } from "./messageActions";
import { OpenMessageMenu } from "./MessageMenu";
import { type MessageTarget, reactionKey } from "./messageReactions";

/** How far a swipe goes before letting go replies. */
const REPLY_AT = 56;
/** Past it, the bubble follows the finger this much less. */
const RESISTANCE = 0.2;
const HOLD_MS = 320;
/** How long the bubble a reply led back to stays lit. */
const LIT_MS = 500;
const BADGE = 26;
/** The badge sits on the bubble's outer corner, past its text, and adds no height, so nothing around it moves. */
const BADGE_OUT = 18;
const REPLY_ICON = 32;
const PLAIN_TEXT = { selectable: false };

/**
 * One bubble in an orchestrator's chat: a press and hold opens its menu, a
 * swipe to the right replies to it, and its reaction hangs from its corner.
 */
export function MessageBubble({ target, copyText, own = false, swipes = true, size, bubble, children, testID }: {
	/** The message it stands for; without one it can only be copied. */
	target?: MessageTarget;
	copyText: string;
	/** The person's own, on the right. */
	own?: boolean;
	/** Off for a bubble that scrolls sideways itself. */
	swipes?: boolean;
	size?: StyleProp<ViewStyle>;
	bubble?: StyleProp<ViewStyle>;
	children: ReactNode;
	testID?: string;
}) {
	const styles = useThemedStyles(makeStyles);
	const reduceMotion = useReducedMotion();
	const actions = useContext(MessageActionsContext);
	const openMenu = useContext(OpenMessageMenu);
	const box = useRef<ViewInstance>(null);
	const [lifted, setLifted] = useState(false);
	const x = useSharedValue(0);
	const armed = useSharedValue(false);
	// Built on first use: a bubble scrolled past pays for neither.
	const [swiped, setSwiped] = useState(false);
	const [flashes, setFlashes] = useState(0);
	const reaction = target && actions?.reactions.get(reactionKey(target));
	const canReply = Boolean(target && swipes && actions?.reply);

	const finder = actions?.finder;
	const { messageId, revision, start } = target ?? {};
	useEffect(() => {
		if (!finder || messageId === undefined || revision === undefined) return;
		return finder.add({
			source: { messageId, revision, start },
			view: () => box.current,
			flash: () => setFlashes((count) => count + 1),
		});
	}, [finder, messageId, revision, start]);

	const latest = useRef({ target, copyText, own, bubble, children, actions, openMenu, reaction });
	latest.current = { target, copyText, own, bubble, children, actions, openMenu, reaction };
	const open = useCallback(() => {
		const { target, copyText, own, bubble, children, reaction } = latest.current;
		const measure = (then: (frame: { x: number; y: number; width: number; height: number } | undefined) => void) => {
			if (!box.current) return then(undefined);
			box.current.measureInWindow((left, top, width, height) => then(width && height ? { x: left, y: top, width, height } : undefined));
		};
		measure((frame) => {
			if (!frame || !latest.current.openMenu) return;
			haptics.press();
			// Left open, iOS hides it under the menu and brings it back without the conversation following.
			Keyboard.dismiss();
			latest.current.openMenu({ frame, measure, target, copyText, own, reaction, setLifted, content: <BubbleTextContext.Provider value={PLAIN_TEXT}><View style={[bubble, { width: frame.width }]}>{children}</View></BubbleTextContext.Provider> });
		});
	}, []);
	const onGesture = useMountedCallback((action: "open" | "showArrow" | "arm" | "reply") => {
		if (action === "open") return open();
		if (action === "showArrow") return setSwiped(true);
		if (action === "arm") return haptics.armed();
		const { target, actions } = latest.current;
		if (target) actions?.reply?.(target);
	});

	const gesture = useMemo(() => {
		const swipe = Gesture.Pan()
			.enabled(canReply)
			.activeOffsetX(14)
			.failOffsetX(-10)
			.failOffsetY([-10, 10])
			.onStart(() => scheduleOnRN(onGesture, "showArrow"))
			.onUpdate((event) => {
				const dragged = Math.max(0, event.translationX);
				x.value = dragged <= REPLY_AT ? dragged : REPLY_AT + (dragged - REPLY_AT) * RESISTANCE;
				const past = dragged >= REPLY_AT;
				if (past !== armed.value) {
					armed.value = past;
					if (past) scheduleOnRN(onGesture, "arm");
				}
			})
			.onEnd(() => {
				if (armed.value) scheduleOnRN(onGesture, "reply");
			})
			.onFinalize(() => {
				armed.value = false;
				x.value = reduceMotion ? 0 : withSpring(0, spring.snappy);
			});
		const hold = Gesture.LongPress().minDuration(HOLD_MS).maxDistance(12).onStart(() => scheduleOnRN(onGesture, "open"));
		return Gesture.Race(swipe, hold);
	}, [armed, canReply, onGesture, reduceMotion, x]);
	const moved = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
	const text = useMemo(() => ({ selectable: false, openMenu: open }), [open]);

	return (
		<View style={[own ? styles.own : styles.theirs, size]}>
			{canReply && swiped ? <ReplyArrow x={x} /> : null}
			<GestureDetector gesture={gesture}>
				<Animated.View style={[moved, lifted && styles.lifted]}>
					<View ref={box} collapsable={false} style={bubble} testID={testID}>
						<BubbleTextContext.Provider value={text}>{children}</BubbleTextContext.Provider>
						{target && flashes ? <Highlight flashes={flashes} style={[bubble, styles.glow, own && styles.glowOwn]} /> : null}
					</View>
					<LayoutAnimationConfig skipEntering>
						{reaction ? (
							<Animated.View key={reaction.id} entering={reduceMotion ? undefined : ZoomIn.duration(duration.base)} exiting={reduceMotion ? undefined : ZoomOut.duration(duration.fast)} style={[styles.badgePlace, own ? styles.badgeOwn : styles.badgeTheirs]}>
								<Pressable accessibilityRole="button" accessibilityLabel={`Remove ${reaction.emoji} reaction`} hitSlop={space.sm} onPress={() => { haptics.tap(); actions?.unreact(reaction.id); }} style={styles.badge}>
									<Text allowFontScaling={false} style={styles.badgeText}>{reaction.emoji}</Text>
								</Pressable>
							</Animated.View>
						) : null}
					</LayoutAnimationConfig>
				</Animated.View>
			</GestureDetector>
		</View>
	);
}

function ReplyArrow({ x }: { x: SharedValue<number> }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const arrow = useAnimatedStyle(() => ({
		opacity: interpolate(x.value, [12, REPLY_AT], [0, 1], "clamp"),
		transform: [{ scale: interpolate(x.value, [12, REPLY_AT], [0.5, 1], "clamp") }],
	}));
	return <Animated.View pointerEvents="none" style={[styles.arrow, arrow]}><AppSymbol name="reply" size={iconSize.sm} color={t.textPrimary} /></Animated.View>;
}

/** Lights up on each flash, from however lit it still is. */
function Highlight({ flashes, style }: { flashes: number; style: StyleProp<ViewStyle> }) {
	const lit = useSharedValue(0);
	useEffect(() => { lit.value = withSequence(withTiming(1, { duration: duration.base }), withDelay(LIT_MS, withTiming(0, { duration: duration.slower }))); }, [flashes, lit]);
	const glow = useAnimatedStyle(() => ({ opacity: lit.value }));
	return <Animated.View pointerEvents="none" style={[style, glow]} />;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	theirs: { alignSelf: "flex-start" },
	own: { alignSelf: "flex-end" },
	arrow: { position: "absolute", left: space.xs, top: "50%", marginTop: -REPLY_ICON / 2, width: REPLY_ICON, height: REPLY_ICON, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: t.bgElevated },
	lifted: { opacity: 0 },
	glow: { ...StyleSheet.absoluteFill, maxWidth: undefined, backgroundColor: t.textPrimary + "24" },
	glowOwn: { backgroundColor: "rgba(255,255,255,0.28)" },
	badgePlace: { position: "absolute", bottom: -space.xxs },
	badgeTheirs: { right: -BADGE_OUT },
	badgeOwn: { left: -BADGE_OUT },
	// Ringed in the page's colour, so it reads as sitting on the bubble's edge.
	badge: { minWidth: BADGE + 8, height: BADGE, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: t.bgElevated, borderWidth: 2, borderColor: t.bgBase },
	badgeText: { fontSize: 14, lineHeight: 18 },
});

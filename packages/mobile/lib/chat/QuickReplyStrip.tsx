import { createContext, type ReactNode, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { Alert, Pressable, StyleSheet, useWindowDimensions, View, type ViewInstance } from "react-native";
import Animated, { interpolateColor, useAnimatedStyle, useDerivedValue, useSharedValue, withTiming, type SharedValue } from "react-native-reanimated";
import Svg, { Rect } from "react-native-svg";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import { userMessageSurfaceStyle } from "./chatChrome";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { duration, radius, space, stateOpacity, type } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import { draftColors } from "./draftColors";
import { useOrchestratorChat } from "./orchestratorChatContext";
import { deliveryUncertain } from "./pendingSend";
import type { OfferedReplies } from "./quickReplies";

/** What a chat does with a pick, and whether it can take one now. `unresolved` is a failed message that may have arrived: only it can go again. */
export type QuickReplyActions = { disabled: boolean; unresolved?: string; /** The one offer `unresolved` holds back. Absent: any. */ unresolvedTurnId?: string; /** Whether it went. */ onPick(text: string, offer: OfferedReplies, /** Asked again once the reply has filled in. */ stillOffered: () => boolean): Promise<boolean> };

/** The offer the chat shows, and the turn it sits under. */
export const QuickRepliesContext = createContext<(QuickReplyActions & { offer: OfferedReplies }) | undefined>(undefined);

/** How long a pick takes to fill in, before the sent message takes its place. */
export const PICK_MS = duration.slow;
const OUTLINE = 1.5;
const SENT_TEXT = "#ffffff";

/** Sends one pick at a time. One that fails says why, unless the chat's own banner does. */
export function useQuickReplyPick(send: (text: string, offer: OfferedReplies) => Promise<void>): QuickReplyActions["onPick"] {
	const reduceMotion = useReducedMotion();
	const latest = useRef(send);
	latest.current = send;
	const sending = useRef(false);
	return useCallback(async (text, offer, stillOffered) => {
		if (sending.current) return false;
		sending.current = true;
		haptics.tap();
		try {
			if (!reduceMotion) await new Promise((resolve) => setTimeout(resolve, PICK_MS));
			if (!stillOffered()) return false;
			await latest.current(text, offer);
			return true;
		} catch (cause) {
			haptics.error();
			if (!deliveryUncertain(cause)) Alert.alert("Couldn’t send your reply", userFacingError(cause));
			return false;
		} finally {
			sending.current = false;
		}
	}, [reduceMotion]);
}

/** The replies an orchestrator offers, as the person's own unsent bubbles where the sent one will be. */
export function QuickReplyStrip({ turnId }: { turnId: string }) {
	const shown = useContext(QuickRepliesContext);
	return shown?.offer.turnId === turnId ? <Drafts key={shown.offer.messageId} {...shown} /> : null;
}

function Drafts({ offer, disabled, unresolved: unresolvedText, unresolvedTurnId = offer.turnId, onPick }: QuickReplyActions & { offer: OfferedReplies }) {
	const styles = useThemedStyles(makeStyles);
	const reduceMotion = useReducedMotion();
	const { width } = useWindowDimensions();
	const [row, setRow] = useState(width - 2 * space.xl);
	const [picked, setPicked] = useState<number>();
	const unresolved = unresolvedTurnId === offer.turnId ? unresolvedText : undefined;
	const progress = useSharedValue(0);
	// The fill and the fade lead, so the picked reply is solid before it slides over the others.
	const filling = useDerivedValue(() => Math.min(1, progress.value / 0.3));
	const tops = useRef<number[]>([]);
	const open = useRef(false);
	useLayoutEffect(() => {
		open.current = !disabled;
		return () => { open.current = false; };
	}, [disabled]);
	const pick = async (index: number, text: string) => {
		if (picked !== undefined) return;
		setPicked(index);
		progress.value = reduceMotion ? 1 : withTiming(1, { duration: PICK_MS });
		if (await onPick(text, offer, () => open.current)) return;
		setPicked(undefined);
		progress.value = 0;
	};
	return (
		<View style={styles.strip} testID="quick-replies" onLayout={(event) => setRow(event.nativeEvent.layout.width)}>
			{offer.replies.map(({ text, recommended }, index) => (
				<Draft
					key={index}
					text={text}
					recommended={Boolean(recommended)}
					disabled={picked === undefined && (disabled || (unresolved !== undefined && unresolved !== text))}
					maxWidth={Math.floor(row * 0.88)}
					state={picked === undefined ? "offered" : picked === index ? "picked" : "passed"}
					progress={progress}
					filling={filling}
					rise={reduceMotion ? 0 : (tops.current[index] ?? 0) - (tops.current[0] ?? 0)}
					onTop={(top) => { tops.current[index] = top; }}
					onPress={() => void pick(index, text)}
				/>
			))}
		</View>
	);
}

function Draft({ text, recommended, disabled, maxWidth, state, progress, filling, rise, onTop, onPress }: {
	text: string;
	recommended: boolean;
	disabled: boolean;
	maxWidth: number;
	state: "offered" | "picked" | "passed";
	progress: SharedValue<number>;
	filling: SharedValue<number>;
	/** How far above it the sent message will be. */
	rise: number;
	onTop(top: number): void;
	onPress(): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	const { tint } = useOrchestratorChat();
	const { ink, wash } = draftColors(tint ?? t.textPrimary, t.bgBase);
	const sentFill = tint ?? userMessageSurfaceStyle(t).backgroundColor;
	const sentText = tint ? SENT_TEXT : t.textPrimary;
	const placed = useAnimatedStyle(() => state === "offered" ? { opacity: 1, transform: [{ translateY: 0 }] } : state === "picked" ? { opacity: 1, transform: [{ translateY: -rise * progress.value }] } : { opacity: 1 - filling.value, transform: [{ translateY: 0 }] }, [state, rise]);
	const filled = useAnimatedStyle(() => ({ opacity: state === "picked" ? filling.value : 0 }), [state]);
	const words = useAnimatedStyle(() => ({ color: state === "picked" ? interpolateColor(filling.value, [0, 1], [ink, sentText]) : ink }), [state, ink, sentText]);
	return (
		<Animated.View style={[{ maxWidth }, placed]} onLayout={(event) => onTop(event.nativeEvent.layout.y)}>
			<Pressable
				accessibilityRole="button"
				accessibilityLabel={`Suggested reply, ${text}${recommended ? ", recommended" : ""}`}
				accessibilityState={{ disabled }}
				disabled={disabled}
				hitSlop={{ top: space.xxs, bottom: space.xxs }}
				onPress={onPress}
				style={({ pressed }) => [styles.draft, disabled && styles.disabled, pressed && feedback.pressed]}
			>
				{({ pressed }) => <>
					{/* A ripple has no rounded edge on a clear background. */}
					{pressed && feedback.android_ripple ? <View style={[StyleSheet.absoluteFill, { backgroundColor: feedback.android_ripple.color }]} /> : null}
					<Outline color={ink} wash={recommended ? wash : undefined}>
						<Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: sentFill }, filled]} />
					</Outline>
					<Animated.Text style={[styles.text, recommended && state !== "picked" && styles.recommended, words]}>{text}</Animated.Text>
				</>}
			</Pressable>
		</Animated.View>
	);
}

/** Drawn as a shape: a dashed rounded border differs between iOS and Android. */
function Outline({ color, wash, children }: { color: string; wash?: string; children: ReactNode }) {
	const box = useRef<ViewInstance>(null);
	const [size, setSize] = useState<{ width: number; height: number }>();
	const measured = (next: { width: number; height: number } | undefined) => setSize((old) => !next?.width || (old?.width === next.width && old.height === next.height) ? old : { width: next.width, height: next.height });
	useLayoutEffect(() => measured(box.current?.getBoundingClientRect?.()), []);
	return (
		<View ref={box} pointerEvents="none" style={StyleSheet.absoluteFill} onLayout={(event) => measured(event.nativeEvent.layout)}>
			{/* Larger than the outline: Android cuts a drawing to whole pixels, and its edge with it. */}
			{size ? (
				<Svg width={size.width + OUTLINE} height={size.height + OUTLINE}>
					<Rect x={OUTLINE / 2} y={OUTLINE / 2} width={size.width - OUTLINE} height={size.height - OUTLINE} rx={radius.xl - OUTLINE / 2} fill={wash ? wash.slice(0, 7) : "none"} fillOpacity={wash ? Number.parseInt(wash.slice(7), 16) / 255 : 0} stroke={color} strokeWidth={OUTLINE} strokeDasharray={wash ? undefined : "5 4"} />
				</Svg>
			) : null}
			{children}
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	// The room a sent message has above and below it, so the picked one is already in its place.
	strip: { alignSelf: "stretch", alignItems: "flex-end", gap: space.sm, paddingTop: space.md, paddingBottom: space.xs },
	disabled: { opacity: stateOpacity.disabled },
	draft: { borderRadius: radius.xl, borderCurve: "continuous", overflow: "hidden", paddingHorizontal: space.lg, paddingVertical: space.md },
	text: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight, textAlign: "left" },
	// Semi-bold is 0.019 em a letter wider: taken back, so the words keep their lines when they turn regular.
	recommended: { fontFamily: "DMSans_600SemiBold", letterSpacing: -0.019 * type.callout.fontSize },
});

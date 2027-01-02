import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import * as Clipboard from "expo-clipboard";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import Animated, { Easing, interpolate, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import type { AppSymbolName } from "../symbols";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { duration, easingCurve, fontScaleCap, iconSize, radius, space, touchTarget, type } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import { ChatMarkdown } from "./ChatMarkdown";
import { MessageActionsContext } from "./messageActions";
import { type MessageTarget, type Reaction, REACTIONS } from "./messageReactions";

type Frame = { x: number; y: number; width: number; height: number };

export type OpenMenu = {
	frame: Frame;
	/** Where the bubble is now: the keyboard closing under the menu moves it. */
	measure(then: (frame: Frame | undefined) => void): void;
	target?: MessageTarget;
	copyText: string;
	/** The whole reply, when this bubble is one of several. */
	wholeText?: string;
	own: boolean;
	reaction?: Reaction;
	/** The bubble itself, drawn again over the dimmed chat. */
	content: ReactNode;
	setLifted(lifted: boolean): void;
};

/** Opens the menu of one bubble. The chat holds a single menu, mounted only while it is open. */
export const OpenMessageMenu = createContext<((menu: OpenMenu) => void) | undefined>(undefined);

export function MessageMenuProvider({ on, hold, children }: { on: boolean; hold(up: boolean): void; children: ReactNode }) {
	const [menu, setMenu] = useState<OpenMenu>();
	const [selecting, setSelecting] = useState<OpenMenu>();
	const release = useRef<ReturnType<typeof setTimeout>>(undefined);
	const open = useCallback((next: OpenMenu) => { clearTimeout(release.current); hold(true); setMenu(next); }, [hold]);
	const select = useCallback((next: OpenMenu) => { clearTimeout(release.current); hold(true); setSelecting(next); }, [hold]);
	const closed = useCallback((then?: () => void) => {
		setMenu(undefined);
		setSelecting(undefined);
		// The keyboard can't open under a page still on its way out.
		clearTimeout(release.current);
		release.current = setTimeout(() => { hold(false); then?.(); }, LEAVE_MS);
	}, [hold]);
	return (
		<OpenMessageMenu.Provider value={on ? open : undefined}>
			{children}
			{menu ? <MessageMenu menu={menu} onClosed={closed} onSelectText={select} /> : null}
			{selecting ? <SelectText menu={selecting} onClose={closed} /> : null}
		</OpenMessageMenu.Provider>
	);
}

const EMOJI_NAMES: Record<(typeof REACTIONS)[number], string> = { "👍": "thumbs up", "👎": "thumbs down", "❤️": "heart", "😂": "laughing", "🎉": "party popper", "😮": "surprised", "🤔": "thinking", "🔥": "fire" };
const EMOJI_CELL = 42;
const RAIL_PAD = 6;
const GAP = space.sm;
const EDGE = space.md;
const MENU_WIDTH = 220;
const CLOSE_MS = 160;
const LEAVE_MS = Platform.OS === "ios" ? 60 : 100;

function MessageMenu({ menu, onClosed, onSelectText }: { menu: OpenMenu; onClosed(then?: () => void): void; onSelectText(menu: OpenMenu): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const reduceMotion = useReducedMotion();
	const insets = useSafeAreaInsets();
	const window = useWindowDimensions();
	const actions = useContext(MessageActionsContext);
	const { target, own, reaction, frame, wholeText } = menu;
	const reacts = Boolean(target?.role === "assistant" && actions?.react);
	const rows: { title: string; icon: AppSymbolName; run(): void; after?: boolean }[] = [
		...(target && actions?.reply ? [{ title: "Reply", icon: "reply" as const, after: true, run: () => actions.reply?.(target) }] : []),
		{ title: "Copy", icon: "copy", run: () => { void Clipboard.setStringAsync(menu.copyText.trim()); haptics.success(); } },
		...(wholeText ? [{ title: "Copy all", icon: "copy" as const, run: () => { void Clipboard.setStringAsync(wholeText.trim()); haptics.success(); } }] : []),
		{ title: "Select text", icon: "selectText", after: true, run: () => onSelectText(menu) },
	];

	const cell = Math.min(EMOJI_CELL, (window.width - 2 * EDGE - 2 * RAIL_PAD) / REACTIONS.length);
	const railWidth = cell * REACTIONS.length + 2 * RAIL_PAD;
	const railHeight = reacts ? cell + 2 * RAIL_PAD : 0;
	const above = railHeight ? railHeight + GAP : 0;
	const below = rows.length * touchTarget + GAP;
	const top = insets.top + EDGE;
	const bottom = window.height - insets.bottom - EDGE;
	const height = Math.min(frame.height, bottom - top - above - below);
	const cut = height < frame.height;
	const restY = Math.min(Math.max(frame.y, top + above), bottom - below - height);
	const beside = (width: number) => Math.min(Math.max(own ? frame.x + frame.width - width : frame.x, EDGE), window.width - EDGE - width);

	const progress = useSharedValue(0);
	const from = useSharedValue(cut ? restY : frame.y);
	const leaving = useRef(false);
	const shown = () => {
		menu.setLifted(true);
		progress.value = withTiming(1, reduceMotion ? { duration: CLOSE_MS } : { duration: duration.slow, easing: Easing.bezier(...easingCurve.standard) });
	};
	const finish = (then?: () => void) => {
		menu.setLifted(false);
		// One frame with both drawn, so the bubble never blinks out between them.
		requestAnimationFrame(() => onClosed(then));
	};
	const close = (then?: () => void) => {
		if (leaving.current) return;
		leaving.current = true;
		menu.measure((now) => {
			if (now && !cut) from.value = now.y;
			const done = () => finish(then);
			progress.value = withTiming(0, { duration: CLOSE_MS, easing: Easing.out(Easing.cubic) }, () => { "worklet"; scheduleOnRN(done); });
		});
	};

	const scrim = useAnimatedStyle(() => ({ opacity: Math.min(1, progress.value) }));
	const lift = useAnimatedStyle(() => ({ transform: [{ translateY: from.value + (restY - from.value) * progress.value }] }));
	const rail = useAnimatedStyle(() => ({ opacity: Math.min(1, progress.value * 1.5), transform: [{ translateY: from.value + (restY - from.value) * progress.value - above }, { scale: reduceMotion ? 1 : interpolate(progress.value, [0, 1], [0.7, 1]) }] }));
	const list = useAnimatedStyle(() => ({ opacity: Math.min(1, progress.value * 1.5), transform: [{ translateY: from.value + (restY - from.value) * progress.value + height + GAP }, { scale: reduceMotion ? 1 : interpolate(progress.value, [0, 1], [0.85, 1]) }] }));

	return (
		<Modal visible transparent animationType="none" statusBarTranslucent navigationBarTranslucent supportedOrientations={["portrait", "landscape"]} onShow={shown} onRequestClose={() => close()}>
			<Animated.View style={[StyleSheet.absoluteFill, styles.scrim, scrim]}>
				<Pressable accessibilityRole="button" accessibilityLabel="Close menu" style={StyleSheet.absoluteFill} onPress={() => close()} />
			</Animated.View>
			<Animated.View pointerEvents={cut ? "auto" : "none"} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.bubble, { left: frame.x, width: frame.width, height }, lift]}>
				{cut ? <ScrollView contentOffset={{ x: 0, y: Math.min(frame.height - height, Math.max(0, restY - frame.y)) }} style={styles.cut}><Pressable accessible={false} onPress={() => close()}>{menu.content}</Pressable></ScrollView> : menu.content}
			</Animated.View>
			{reacts ? (
				<Animated.View accessibilityRole="toolbar" style={[styles.rail, { left: beside(railWidth), width: railWidth, height: railHeight, transformOrigin: own ? "bottom right" : "bottom left" }, rail]} testID="message-reactions">
					{REACTIONS.map((emoji) => {
						const chosen = reaction?.emoji === emoji;
						return (
							<Pressable
								key={emoji}
								accessibilityRole="button"
								accessibilityLabel={chosen ? `Remove ${EMOJI_NAMES[emoji]} reaction` : `React with ${EMOJI_NAMES[emoji]}`}
								accessibilityState={{ selected: chosen }}
								onPress={() => {
									haptics.select();
									if (chosen) actions?.unreact(reaction.id);
									else if (target) actions?.react?.(target, emoji);
									close();
								}}
								style={({ pressed }) => [styles.emoji, { width: cell, height: cell }, (chosen || pressed) && styles.chosen]}
							>
								<Text allowFontScaling={false} style={styles.emojiText}>{emoji}</Text>
							</Pressable>
						);
					})}
				</Animated.View>
			) : null}
			<Animated.View accessibilityRole="menu" style={[styles.list, { left: beside(MENU_WIDTH), transformOrigin: own ? "top right" : "top left" }, list]} testID="message-menu">
				{rows.map((row, index) => (
					<Pressable
						key={row.title}
						accessibilityRole="menuitem"
						android_ripple={{ color: t.bgElevatedHover }}
						onPress={() => {
							haptics.tap();
							if (row.after) return close(row.run);
							row.run();
							close();
						}}
						style={({ pressed }) => [styles.row, index > 0 && styles.divided, pressed && Platform.OS === "ios" && { backgroundColor: t.bgElevatedHover }]}
					>
						<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.title}>{row.title}</Text>
						<AppSymbol name={row.icon} size={iconSize.md} color={t.textSecondary} />
					</Pressable>
				))}
			</Animated.View>
		</Modal>
	);
}

/** The message on a page of its own, where a press and hold selects its text. */
function SelectText({ menu, onClose }: { menu: OpenMenu; onClose(): void }) {
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	return (
		<Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={() => onClose()}>
			<View style={[styles.page, Platform.OS === "android" && { paddingTop: insets.top }]}>
				<View style={styles.bar}>
					<Text accessibilityRole="header" maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.heading}>Select text</Text>
					<Pressable accessibilityRole="button" hitSlop={space.sm} onPress={() => onClose()} style={styles.done}><Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.doneText}>Done</Text></Pressable>
				</View>
				<ScrollView contentContainerStyle={[styles.pageBody, { paddingBottom: insets.bottom + space.xl }]}>
					<ChatMarkdown text={menu.copyText} continuousSelection />
				</ScrollView>
			</View>
		</Modal>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	scrim: { backgroundColor: t.scrim },
	bubble: { position: "absolute", top: 0 },
	cut: { borderRadius: radius.xl, borderCurve: "continuous" },
	rail: { position: "absolute", top: 0, flexDirection: "row", padding: RAIL_PAD, borderRadius: radius.pill, backgroundColor: t.bgElevated, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault, boxShadow: "0 8px 24px rgba(0,0,0,0.28)" },
	emoji: { alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
	chosen: { backgroundColor: t.bgElevatedHover },
	emojiText: { fontSize: 26, lineHeight: 34 },
	list: { position: "absolute", top: 0, width: MENU_WIDTH, borderRadius: radius.lg, borderCurve: "continuous", overflow: "hidden", backgroundColor: t.bgElevated, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault },
	row: { height: touchTarget, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.lg },
	divided: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: t.borderSubtle },
	title: { ...type.callout, color: t.textPrimary },
	page: { flex: 1, backgroundColor: t.bgBase },
	bar: { minHeight: 52, flexDirection: "row", alignItems: "center", justifyContent: "center", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.borderSubtle },
	heading: { ...type.headline, color: t.textPrimary },
	done: { position: "absolute", right: space.lg, minHeight: touchTarget, justifyContent: "center" },
	doneText: { ...type.headline, color: t.accent },
	pageBody: { padding: space.xl },
});

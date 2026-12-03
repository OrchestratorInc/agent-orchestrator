import { useRouter, type Href } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Image, Modal, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, { Easing, interpolate, runOnJS, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppSymbol } from "./AppSymbol";
import { haptics } from "./haptics";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { iconSize, radius, space, type } from "./tokens";
import { useReducedMotion } from "./useReducedMotion";
// The app's own pull-request glyph, as the header drew it (see BoardHeaderItems).
import PULL_REQUEST_GLYPH from "../assets/icons/pull-request.png";

/** What the badge prints; past this it stops growing. */
const MAX_BADGE = 99;
// The panel's share of the screen, as the old drawer's, never wider than a phone's.
const PANEL_SHARE = 0.76;
const PANEL_MAX = 320;
// In on iOS's drawer curve; out a touch quicker.
const SLIDE_IN = { duration: 320, easing: Easing.bezier(0.32, 0.72, 0, 1) };
const SLIDE_OUT = { duration: 220, easing: Easing.bezier(0.4, 0, 0.2, 1) };
// How long a pushed page takes to settle under the panel before it slides off it.
const PUSH_SETTLE_MS = 380;

type Destination = { id: string; label: string; href: Href; badge?: number; icon: (color: string) => React.ReactNode };

/**
 * The board's sidebar: Pull requests, Notifications and Settings, behind the
 * header's menu button. A panel slides in from the leading edge over a
 * dimmed board; a tap on the board or a swipe back toward the edge puts it
 * away. A destination opens under it, and the panel slides off once the page
 * has settled, so what it reveals is that page.
 *
 * Pull requests and notifications come from a paired machine, so a board with
 * none lists Settings alone; pairing starts from there.
 */
export function BoardSidebar({ visible, onClose, unread = 0, paired = true }: {
	visible: boolean;
	onClose(): void;
	/** Unread notifications, badged on their row. */
	unread?: number;
	/** A machine is paired: pull requests and notifications have somewhere to come from. */
	paired?: boolean;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const insets = useSafeAreaInsets();
	const { width } = useWindowDimensions();
	const panelWidth = Math.min(width * PANEL_SHARE, PANEL_MAX);
	const reduceMotion = useReducedMotion();
	// 0 put away, 1 open; a drag moves it between.
	const open = useSharedValue(0);
	const [mounted, setMounted] = useState(visible);
	const awaitingShow = useRef(false);
	const startOpen = () => {
		if (!awaitingShow.current) return;
		awaitingShow.current = false;
		open.value = withTiming(1, SLIDE_IN);
	};
	useEffect(() => {
		if (visible) {
			if (reduceMotion) { open.value = 1; setMounted(true); return; }
			open.value = 0;
			awaitingShow.current = true;
			// Reopened while still sliding off: already on screen.
			if (mounted) startOpen();
			else setMounted(true);
		} else if (mounted) {
			awaitingShow.current = false;
			if (reduceMotion) { open.value = 0; setMounted(false); return; }
			open.value = withTiming(0, SLIDE_OUT, (done) => { if (done) runOnJS(setMounted)(false); });
		}
	}, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

	// A swipe back toward the edge drags the panel with the finger; let go past
	// a third of the way, or with a flick, and it closes, else it settles open.
	const drag = Gesture.Pan()
		.activeOffsetX([-12, 12])
		.failOffsetY([-16, 16])
		.onUpdate((event) => {
			open.value = Math.min(1, Math.max(0, 1 + event.translationX / panelWidth));
		})
		.onEnd((event) => {
			if (open.value < 0.67 || event.velocityX < -600) runOnJS(onClose)();
			else open.value = withTiming(1, SLIDE_IN);
		});

	const panelStyle = useAnimatedStyle(() => ({ transform: [{ translateX: interpolate(open.value, [0, 1], [-panelWidth, 0]) }] }));
	const scrimStyle = useAnimatedStyle(() => ({ opacity: open.value }));

	const go = (href: Href) => {
		haptics.select();
		router.navigate(href);
		setTimeout(onClose, reduceMotion ? 0 : PUSH_SETTLE_MS);
	};
	const ink = t.textPrimary;
	const destinations: Destination[] = [
		...(paired ? [
			{ id: "prs", label: "Pull requests", href: "/prs" as Href, icon: (color: string) => <Image source={PULL_REQUEST_GLYPH} style={[styles.glyph, { tintColor: color }]} /> },
			{ id: "notifications", label: "Notifications", href: "/notifications" as Href, badge: unread, icon: (color: string) => <AppSymbol name="notifications" size={iconSize.lg} color={color} /> },
		] : []),
		{ id: "settings", label: "Settings", href: "/settings" as Href, icon: (color: string) => <AppSymbol name="settings" size={iconSize.lg} color={color} /> },
	];

	return (
		<Modal visible={mounted} transparent animationType="none" statusBarTranslucent onRequestClose={onClose} onShow={startOpen}>
			<GestureHandlerRootView style={styles.root}>
				{/* The board behind, dimmed: a tap there puts the panel away. */}
				<Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: t.scrim }, scrimStyle]}>
					<Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close menu" testID="board-sidebar-scrim" />
				</Animated.View>
				<GestureDetector gesture={drag}>
					<Animated.View
						accessibilityViewIsModal
						style={[styles.panel, { width: panelWidth, paddingTop: insets.top + space.lg, paddingBottom: insets.bottom + space.lg }, panelStyle]}
						testID="board-sidebar"
					>
						{destinations.map((destination) => (
							<Pressable
								key={destination.id}
								accessibilityRole="button"
								accessibilityLabel={destination.badge ? `${destination.label}, ${destination.badge} unread` : destination.label}
								onPress={() => go(destination.href)}
								style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
								testID={`board-sidebar-${destination.id}`}
							>
								<View style={styles.icon}>{destination.icon(ink)}</View>
								<Text style={styles.label} numberOfLines={1}>{destination.label}</Text>
								{destination.badge ? (
									<View style={styles.badge}>
										<Text style={styles.badgeText}>{destination.badge > MAX_BADGE ? `${MAX_BADGE}+` : destination.badge}</Text>
									</View>
								) : null}
							</Pressable>
						))}
					</Animated.View>
				</GestureDetector>
			</GestureHandlerRootView>
		</Modal>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		root: { flex: 1 },
		panel: {
			position: "absolute",
			top: 0,
			bottom: 0,
			left: 0,
			gap: space.xxs,
			paddingHorizontal: space.sm,
			backgroundColor: t.bgBase,
			borderTopRightRadius: radius.xxl,
			borderBottomRightRadius: radius.xxl,
			borderCurve: "continuous",
			shadowColor: "#000",
			shadowOpacity: 0.18,
			shadowRadius: 24,
			shadowOffset: { width: 4, height: 0 },
			elevation: 12,
		},
		row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 48, paddingHorizontal: space.md, borderRadius: radius.lg, borderCurve: "continuous" },
		rowPressed: { backgroundColor: t.bgSubtle },
		icon: { width: 24, alignItems: "center" },
		glyph: { width: iconSize.lg, height: iconSize.lg },
		label: { ...type.body, fontFamily: "DMSans_500Medium", color: t.textPrimary, flex: 1 },
		badge: { minWidth: 22, height: 22, paddingHorizontal: 6, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: t.red },
		badgeText: { fontFamily: "DMSans_600SemiBold", color: "#ffffff", fontSize: 12, lineHeight: 15, fontWeight: "600", fontVariant: ["tabular-nums"] },
	});

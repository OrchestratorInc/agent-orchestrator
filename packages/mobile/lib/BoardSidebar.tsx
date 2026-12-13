import { useRouter, type Href } from "expo-router";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { BackHandler, Image, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { Easing, interpolate, runOnJS, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppSymbol } from "./AppSymbol";
import { haptics } from "./haptics";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { iconSize, radius, space, type } from "./tokens";
import { useReducedMotion } from "./useReducedMotion";
import { Feather } from "./icons";
// The app's own pull-request glyph, as the header drew it (see BoardHeaderItems).
import PULL_REQUEST_GLYPH from "../assets/icons/pull-request.png";
import MASCOT from "../assets/mascot.png";

/** What the badge prints; past this it stops growing. */
const MAX_BADGE = 99;
// How far the board slides aside: the panel's width, as the old drawer's.
const PANEL_SHARE = 0.78;
const PANEL_MAX = 320;
// In on iOS's drawer curve; out a touch quicker.
const SLIDE_IN = { duration: 360, easing: Easing.bezier(0.32, 0.72, 0, 1) };
const SLIDE_OUT = { duration: 280, easing: Easing.bezier(0.32, 0.72, 0, 1) };
// The pushed-aside board's corners, and how far the panel trails it in.
const BOARD_CORNER = 28;
const PANEL_PARALLAX = 0.3;

type SidebarControl = { open(): void; close(): void };
const SidebarContext = createContext<SidebarControl>({ open: () => {}, close: () => {} });

/** Opens and closes the board's sidebar, from a page on the board (the header's menu button). */
export function useBoardSidebar(): SidebarControl {
	return useContext(SidebarContext);
}

/**
 * The board's sidebar, around the tabs: the whole board, header and tab bar
 * included, slides aside with rounded corners to show the panel under it, as
 * ChatGPT's and Claude's apps do. The panel is headed by Orchestrator's
 * mascot and name, and holds Pull requests, Artifacts, Usage and
 * Notifications, with Settings at its foot. A tap on the board, or dragging
 * it back, slides it home; a destination opens over everything as the board
 * slides home under it.
 *
 * Pull requests and notifications come from a paired machine, so a board with
 * none lists Settings alone; pairing starts from there.
 */
export function BoardSidebar({ unread = 0, paired = true, children }: {
	/** Unread notifications, badged on their row. */
	unread?: number;
	/** A machine is paired: pull requests and notifications have somewhere to come from. */
	paired?: boolean;
	children: ReactNode;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const insets = useSafeAreaInsets();
	const { width } = useWindowDimensions();
	const panelWidth = Math.min(width * PANEL_SHARE, PANEL_MAX);
	const reduceMotion = useReducedMotion();
	// 0 home, 1 aside; a drag moves it between.
	const aside = useSharedValue(0);
	const [isOpen, setIsOpen] = useState(false);

	const open = useCallback(() => {
		haptics.select();
		setIsOpen(true);
		aside.value = reduceMotion ? 1 : withTiming(1, SLIDE_IN);
	}, [aside, reduceMotion]);
	const close = useCallback(() => {
		const settle = () => setIsOpen(false);
		if (reduceMotion) { aside.value = 0; settle(); return; }
		aside.value = withTiming(0, SLIDE_OUT, (done) => { if (done) runOnJS(settle)(); });
	}, [aside, reduceMotion]);
	const control = useMemo(() => ({ open, close }), [open, close]);
	useEffect(() => {
		if (!isOpen) return;
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => { close(); return true; });
		return () => subscription.remove();
	}, [isOpen, close]);

	// Dragging the board back toward the edge carries it with the finger; let
	// go past a third of the way, or with a flick, and it slides home.
	const drag = Gesture.Pan()
		.activeOffsetX([-10, 10])
		.failOffsetY([-14, 14])
		.onUpdate((event) => {
			aside.value = Math.min(1, Math.max(0, 1 + event.translationX / panelWidth));
		})
		.onEnd((event) => {
			if (aside.value < 0.67 || event.velocityX < -500) runOnJS(close)();
			else aside.value = withTiming(1, SLIDE_IN);
		});

	const boardStyle = useAnimatedStyle(() => ({
		transform: [{ translateX: aside.value * panelWidth }],
		borderRadius: aside.value * BOARD_CORNER,
	}));
	const shadeStyle = useAnimatedStyle(() => ({ opacity: aside.value * 0.12 }));
	const panelStyle = useAnimatedStyle(() => ({
		opacity: interpolate(aside.value, [0, 0.4, 1], [0, 0.6, 1]),
		transform: [{ translateX: (aside.value - 1) * panelWidth * PANEL_PARALLAX }],
	}));

	const go = (href: Href) => {
		haptics.select();
		router.navigate(href);
		close();
	};
	const row = (id: string, label: string, href: Href, icon: ReactNode, badge = 0) => (
		<Pressable
			key={id}
			accessibilityRole="button"
			accessibilityLabel={badge ? `${label}, ${badge} unread` : label}
			onPress={() => go(href)}
			style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
			testID={`board-sidebar-${id}`}
		>
			<View style={styles.icon}>{icon}</View>
			<Text style={styles.label} numberOfLines={1}>{label}</Text>
			{badge ? (
				<View style={styles.badge}>
					<Text style={styles.badgeText}>{badge > MAX_BADGE ? `${MAX_BADGE}+` : badge}</Text>
				</View>
			) : null}
		</Pressable>
	);

	return (
		<SidebarContext.Provider value={control}>
			<View style={styles.root}>
				{/* The panel, under the board, coming in as the board slides aside. */}
				<Animated.View
					accessibilityElementsHidden={!isOpen}
					importantForAccessibility={isOpen ? "auto" : "no-hide-descendants"}
					pointerEvents={isOpen ? "auto" : "none"}
					style={[styles.panel, { width: panelWidth, paddingTop: insets.top + space.xl, paddingBottom: insets.bottom + space.md }, panelStyle]}
					testID="board-sidebar"
				>
					<View style={styles.group}>
						{/* Who it is: the mascot and the app's name, as desktop's sidebar is headed. */}
						<View style={styles.brand} accessible accessibilityRole="header" accessibilityLabel="Orchestrator">
							<Image source={MASCOT} style={styles.mascot} resizeMode="contain" />
							<Text style={styles.brandName}>Orchestrator</Text>
						</View>
						{paired ? row("prs", "Pull requests", "/prs", <Image source={PULL_REQUEST_GLYPH} style={[styles.glyph, { tintColor: t.textPrimary }]} />) : null}
						{paired ? row("artifacts", "Artifacts", "/artifacts", <Feather name="file-text" size={iconSize.lg} color={t.textPrimary} strokeWidth={1.75} />) : null}
						{paired ? row("usage", "Usage", "/usage", <Feather name="bar-chart" size={iconSize.lg} color={t.textPrimary} strokeWidth={1.75} />) : null}
						{paired ? row("notifications", "Notifications", "/notifications", <AppSymbol name="notifications" size={iconSize.lg} color={t.textPrimary} />, unread) : null}
					</View>
					<View style={styles.group}>
						{row("settings", "Settings", "/settings", <AppSymbol name="settings" size={iconSize.lg} color={t.textPrimary} />)}
					</View>
				</Animated.View>
				{/* The board itself, pushed aside whole: header, list and tab bar. */}
				<Animated.View style={[styles.board, boardStyle]}>
					<View
						style={styles.boardContent}
						accessibilityElementsHidden={isOpen}
						importantForAccessibility={isOpen ? "no-hide-descendants" : "auto"}
					>
						{children}
					</View>
					{isOpen ? (
						<GestureDetector gesture={drag}>
							<Animated.View style={StyleSheet.absoluteFill}>
								<Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.shade, shadeStyle]} />
								<Pressable style={StyleSheet.absoluteFill} onPress={close} accessibilityRole="button" accessibilityLabel="Close menu" testID="board-sidebar-scrim" />
							</Animated.View>
						</GestureDetector>
					) : null}
				</Animated.View>
			</View>
		</SidebarContext.Provider>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		root: { flex: 1, backgroundColor: t.bgColumn },
		panel: { position: "absolute", top: 0, bottom: 0, left: 0, justifyContent: "space-between", paddingHorizontal: space.sm },
		group: { gap: space.xxs },
		brand: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingBottom: space.lg },
		mascot: { width: 36, height: 28 },
		brandName: { ...type.title3, fontSize: 20, fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary },
		board: { flex: 1, overflow: "hidden", borderCurve: "continuous", backgroundColor: t.bgBase, shadowColor: "#000", shadowOpacity: 0.16, shadowRadius: 24, shadowOffset: { width: -4, height: 0 } },
		boardContent: { flex: 1 },
		shade: { backgroundColor: "#000" },
		row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 50, paddingHorizontal: space.md, borderRadius: radius.lg, borderCurve: "continuous" },
		rowPressed: { backgroundColor: t.bgElevated },
		icon: { width: 26, alignItems: "center" },
		glyph: { width: iconSize.lg, height: iconSize.lg },
		label: { ...type.body, fontSize: 17, fontFamily: "DMSans_500Medium", color: t.textPrimary, flex: 1 },
		badge: { minWidth: 22, height: 22, paddingHorizontal: 6, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: t.red },
		badgeText: { fontFamily: "DMSans_600SemiBold", color: "#ffffff", fontSize: 12, lineHeight: 15, fontWeight: "600", fontVariant: ["tabular-nums"] },
	});

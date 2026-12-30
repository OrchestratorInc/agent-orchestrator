import { useEffect, useState } from "react";
import { useNavigation } from "expo-router";
import { BackHandler, Image, StyleSheet, Text, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import MASCOT from "../assets/mascot.png";
import { completeOnboarding } from "../lib/onboardingNavigation";
import { askForPushPermission } from "../lib/push";
import { MOBILE_EVENTS } from "../lib/telemetry/events";
import { mobileTelemetry } from "../lib/telemetry/runtime";
import { useTheme, useThemedStyles, useThemeState } from "../lib/ThemeProvider";
import type { Theme } from "../lib/theme";
import { Button, MASCOT_ASPECT } from "../lib/ui";
import { useReducedMotion } from "../lib/useReducedMotion";
import { radius, space, type } from "../lib/tokens";

/**
 * The app's own ask before the OS prompt, the last step of onboarding for a
 * phone that signed in (pairing asks the OS directly). The OS prompt can be
 * shown once: Continue spends it, Not Now keeps it for Settings.
 */
export default function AllowNotificationsScreen() {
	const styles = useThemedStyles(makeStyles);
	const navigation = useNavigation();
	const insets = useSafeAreaInsets();
	const [asking, setAsking] = useState(false);

	function finish(choice: "allow" | "not_now", granted: boolean) {
		mobileTelemetry()?.capture(MOBILE_EVENTS.pushPromptAnswered, { choice, granted, from: "onboarding" });
		completeOnboarding(navigation);
	}

	function allow() {
		if (asking) return;
		setAsking(true);
		void askForPushPermission()
			.catch(() => false)
			.then((granted) => finish("allow", granted));
	}

	// Android's back button means "not now", not a way back into onboarding.
	useEffect(() => {
		const sub = BackHandler.addEventListener("hardwareBackPress", () => {
			if (!asking) finish("not_now", false);
			return true;
		});
		return () => sub.remove();
	});

	return (
		<View style={[styles.screen, { paddingBottom: insets.bottom + space.lg }]}>
			<LockScreenPicture />
			<View style={styles.copy}>
				<Text accessibilityRole="header" style={styles.title}>Know when your agents need you</Text>
				<Text style={styles.lede}>Get notified when an agent finishes, needs your approval, or a PR is ready.</Text>
			</View>
			<Button title="Continue" loading={asking} onPress={allow} style={styles.cta} />
			<Button
				title="Not Now"
				variant="ghost"
				disabled={asking}
				onPress={() => finish("not_now", false)}
				style={[styles.cta, styles.secondary]}
			/>
		</View>
	);
}

/**
 * The bottom of a lock screen with a stack of notifications from the app, the
 * newest settling on top. One image to a screen reader; the headline says it.
 */
function LockScreenPicture() {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { scheme } = useThemeState();
	// Light mode turns the roles round, as a light lock screen does: a grey
	// phone with white cards. Dark keeps a dark phone with lighter cards.
	const light = scheme === "light";
	const phoneFill = { backgroundColor: light ? t.bgElevated : t.bgSurface };
	const cardFill = { backgroundColor: light ? t.bgSurface : t.bgElevated };
	const backFill = { backgroundColor: light ? t.bgSurface : t.bgElevatedHover };
	const reduceMotion = useReducedMotion();
	const arrived = useSharedValue(reduceMotion ? 1 : 0);
	useEffect(() => {
		if (reduceMotion) return;
		arrived.value = withTiming(1, { duration: 520, easing: Easing.out(Easing.cubic) });
	}, [arrived, reduceMotion]);
	const front = useAnimatedStyle(() => ({
		opacity: arrived.value,
		transform: [{ translateY: (1 - arrived.value) * -18 }],
	}));

	return (
		<View style={styles.art} accessible accessibilityRole="image" accessibilityLabel="A notification from Orchestrator on the lock screen">
			<View style={[styles.phone, phoneFill]}>
				<View style={styles.stack}>
					<View style={[styles.card, backFill, styles.cardBack2]} />
					<View style={[styles.card, backFill, styles.cardBack1]} />
					<Animated.View style={[styles.card, cardFill, styles.cardFront, front]}>
						<View style={styles.appIcon}>
							<Image source={MASCOT} style={styles.mascot} resizeMode="contain" />
						</View>
						<View style={styles.lines}>
							<View style={styles.lineRow}>
								<View style={[styles.line, styles.lineTitle]} />
								<View style={[styles.line, styles.lineTime]} />
							</View>
							<View style={[styles.line, styles.lineBody]} />
							<View style={[styles.line, styles.lineBodyShort]} />
						</View>
					</Animated.View>
				</View>
				<View style={styles.lockButtons}>
					<View style={[styles.lockButton, cardFill]} />
					<View style={[styles.lockButton, cardFill]} />
				</View>
				<View style={styles.homeIndicator} />
			</View>
			{/* The phone runs up out of the picture: its top fades into the page. */}
			<Svg style={styles.fade} pointerEvents="none">
				<Defs>
					<LinearGradient id="lockScreenFade" x1="0" y1="0" x2="0" y2="1">
						<Stop offset="0" stopColor={t.bgBase} stopOpacity={1} />
						<Stop offset="1" stopColor={t.bgBase} stopOpacity={0} />
					</LinearGradient>
				</Defs>
				<Rect width="100%" height="100%" fill="url(#lockScreenFade)" />
			</Svg>
		</View>
	);
}

const PHONE_W = 272;
const PHONE_H = 380;
/** How much of the phone's top fades into the page. */
const FADE_H = 150;
const CARD_H = 72;
const ICON = 40;

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		screen: { flex: 1, backgroundColor: t.bgBase, paddingHorizontal: space.xxl },

		art: { flex: 1, alignItems: "center", justifyContent: "flex-end", overflow: "hidden" },
		phone: {
			width: PHONE_W,
			height: PHONE_H,
			borderBottomLeftRadius: 48,
			borderBottomRightRadius: 48,
			borderCurve: "continuous",
			borderWidth: StyleSheet.hairlineWidth,
			borderTopWidth: 0,
			borderColor: t.borderSubtle,
			paddingHorizontal: space.lg,
			justifyContent: "flex-end",
		},
		stack: { height: CARD_H + 28, marginBottom: space.xxl },
		card: {
			position: "absolute",
			alignSelf: "center",
			height: CARD_H,
			borderRadius: radius.lg,
			borderCurve: "continuous",
			backgroundColor: t.bgElevated,
		},
		cardBack2: { top: 28, width: "82%", opacity: 0.45 },
		cardBack1: { top: 14, width: "91%", opacity: 0.75 },
		cardFront: {
			top: 0,
			width: "100%",
			flexDirection: "row",
			alignItems: "center",
			gap: space.md,
			paddingHorizontal: space.md,
			shadowColor: "#000",
			shadowOpacity: 0.18,
			shadowRadius: 12,
			shadowOffset: { width: 0, height: 6 },
			elevation: 6,
		},
		appIcon: {
			width: ICON,
			height: ICON,
			borderRadius: 10,
			borderCurve: "continuous",
			backgroundColor: t.bgBase,
			alignItems: "center",
			justifyContent: "center",
		},
		mascot: { width: 26, height: 26 * MASCOT_ASPECT },
		lines: { flex: 1, gap: 7 },
		lineRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
		line: { height: 7, borderRadius: 4, backgroundColor: t.textFaint, opacity: 0.45 },
		lineTitle: { width: "45%", height: 9, opacity: 0.7 },
		lineTime: { width: 22 },
		lineBody: { width: "92%" },
		lineBodyShort: { width: "64%" },
		lockButtons: { flexDirection: "row", justifyContent: "space-between", paddingHorizontal: space.md, marginBottom: space.lg },
		lockButton: { width: 40, height: 40, borderRadius: 20, opacity: 0.7 },
		homeIndicator: { alignSelf: "center", width: 110, height: 4, borderRadius: 2, backgroundColor: t.textFaint, opacity: 0.6, marginBottom: space.sm },
		fade: { position: "absolute", width: PHONE_W + 2, alignSelf: "center", bottom: PHONE_H - FADE_H, height: FADE_H },

		copy: { alignItems: "center", paddingTop: space.xxl, paddingBottom: space.huge },
		title: { ...type.title1, color: t.textPrimary, textAlign: "center", maxWidth: 300 },
		lede: { ...type.callout, color: t.textSecondary, textAlign: "center", marginTop: space.sm, maxWidth: 320 },

		cta: { alignSelf: "center", width: "100%", maxWidth: 400 },
		secondary: { marginTop: space.sm },
	});

export { RouteErrorBoundary as ErrorBoundary } from "../lib/RouteErrorBoundary";

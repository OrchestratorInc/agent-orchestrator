import { Alert, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { cancelSignIn, useAccountState } from "./account";
import { AppSymbol } from "./AppSymbol";
import { useCloud } from "./cloud/CloudProvider";
import { cloudErrorMessage } from "./cloud/errors";
import { haptics } from "./haptics";
import { usePressFeedback } from "./pressFeedback";
import { Spinner } from "./Spinner";
import type { PlatformSymbol } from "./symbols";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { font, iconSize, radius, space, touchTarget, type } from "./tokens";

const EXPIRED_SYMBOL: PlatformSymbol = { ios: "person.crop.circle.badge.exclamationmark", android: "account_circle" };
const BROWSER_SYMBOL: PlatformSymbol = { ios: "safari", android: "open_in_new" };
const FAILED_SYMBOL: PlatformSymbol = { ios: "exclamationmark.circle", android: "error" };

/**
 * WorkOS ended this phone's session. Its machines are still here, so nothing
 * else on the board would say so: Cloud workers just stop showing. One quiet
 * notice under the title says it, with the way back at its end, and follows
 * that sign-in through: still open in the browser, or not finished.
 *
 * Drawn the way each platform draws an inset notice: on iOS a grouped surface
 * with continuous corners and a tinted text action that dims while pressed;
 * on Android a Material tonal surface with a text button and its ripple.
 */
export function AccountExpiredBanner() {
	const state = useAccountState();
	const { signIn } = useCloud();
	const start = (resume?: boolean) => { void signIn(resume ? { resume } : undefined).catch((error: unknown) => Alert.alert("Couldn't sign in", cloudErrorMessage(error))); };
	// Only for a person whose session ended; a first sign-in has its own screens.
	if (!("account" in state) || !state.account) return null;
	if (state.kind === "signing-in" && state.waitingForBrowser) {
		return (
			<AccountNotice
				icon={BROWSER_SYMBOL}
				label="Finish signing in"
				secondary={{ label: "Cancel", onPress: () => { void cancelSignIn(); } }}
				action={{ label: "Continue", onPress: () => start(true) }}
			/>
		);
	}
	if (state.kind === "sign-in-failed") {
		return <AccountNotice icon={FAILED_SYMBOL} tone="bad" label="Sign-in didn't finish" hint={state.message} action={{ label: "Try again", onPress: () => start() }} />;
	}
	if (state.kind !== "expired" && state.kind !== "signing-in") return null;
	const signingInAgain = state.kind === "signing-in";
	return (
		<AccountNotice
			icon={EXPIRED_SYMBOL}
			label="Signed out of Orchestrator"
			action={signingInAgain ? undefined : { label: "Sign in", onPress: start }}
			busy={signingInAgain}
		/>
	);
}

type NoticeAction = { label: string; onPress(): void };

export function AccountNotice({ icon, label, hint, tone = "default", action, secondary, busy = false }: {
	icon: PlatformSymbol;
	label: string;
	/** Why, read by screen readers. */
	hint?: string;
	tone?: "default" | "bad";
	action?: NoticeAction;
	secondary?: NoticeAction;
	busy?: boolean;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const glyph = tone === "bad" ? t.red : t.textSecondary;
	return (
		<View style={styles.notice} accessibilityRole="alert" accessibilityHint={hint}>
			<View style={[styles.message, busy && styles.fill]}>
				<AppSymbol name={icon} size={iconSize.md} color={glyph} />
				<Text style={[styles.label, busy && styles.fill]}>{label}</Text>
				{busy ? <Spinner size={iconSize.md} color={t.textSecondary} accessibilityLabel="Signing in" /> : null}
			</View>
			{secondary || action ? (
				<View style={styles.actions}>
					{secondary ? <NoticeButton {...secondary} muted /> : null}
					{action ? <NoticeButton {...action} /> : null}
				</View>
			) : null}
		</View>
	);
}

function NoticeButton({ label, onPress, muted = false }: NoticeAction & { muted?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button", { radius: radius.pill });
	return (
		<Pressable
			accessibilityRole="button"
			android_ripple={feedback.android_ripple}
			hitSlop={space.xxs}
			onPress={() => { haptics.tap(); onPress(); }}
			style={({ pressed }) => [styles.button, pressed && (Platform.OS === "ios" ? styles.pressedIos : feedback.pressed)]}
		>
			<Text style={[styles.buttonText, { color: muted ? t.textSecondary : t.accent }, muted && styles.buttonTextMuted]}>{label}</Text>
		</Pressable>
	);
}

const makeStyles = (t: Theme) => {
	const ios = Platform.OS === "ios";
	const gap = ios ? space.sm : space.md;
	return StyleSheet.create({
		notice: {
			flexDirection: "row",
			flexWrap: "wrap",
			alignItems: "center",
			columnGap: gap,
			marginHorizontal: space.lg,
			marginBottom: space.md,
			paddingLeft: ios ? space.md : space.lg,
			paddingRight: space.xxs,
			minHeight: ios ? touchTarget : 48,
			borderRadius: ios ? 14 : radius.md,
			...(ios ? { borderCurve: "continuous" as const } : {}),
			// The surface the Settings cards use on both platforms: one step up
			// from the page in dark and light (Material's tonal container on Android).
			backgroundColor: t.bgElevated,
		},
		fill: { flexGrow: 1 },
		message: {
			flexDirection: "row",
			alignItems: "center",
			gap,
			maxWidth: "100%",
			paddingVertical: space.sm,
		},
		actions: {
			flexDirection: "row",
			flexWrap: "wrap",
			justifyContent: "flex-end",
			columnGap: gap,
			marginLeft: "auto",
			maxWidth: "100%",
		},
		label: {
			flexShrink: 1,
			color: t.textPrimary,
			fontFamily: ios ? font.regular : font.medium,
			fontSize: ios ? type.callout.fontSize : type.subheadline.fontSize,
			lineHeight: ios ? type.callout.lineHeight : type.subheadline.lineHeight,
			fontWeight: ios ? "400" : "500",
			letterSpacing: ios ? type.callout.letterSpacing : 0.1,
		},
		button: {
			minHeight: touchTarget,
			minWidth: touchTarget,
			justifyContent: "center",
			alignItems: "center",
			paddingHorizontal: ios ? space.sm : space.md,
			borderRadius: radius.pill,
		},
		pressedIos: { opacity: 0.35 },
		buttonText: {
			fontFamily: font.semibold,
			fontSize: ios ? type.callout.fontSize : type.subheadline.fontSize,
			lineHeight: ios ? type.callout.lineHeight : type.subheadline.lineHeight,
			fontWeight: "600",
			letterSpacing: ios ? type.callout.letterSpacing : 0.1,
		},
		buttonTextMuted: { fontFamily: font.medium, fontWeight: "500" },
	});
};

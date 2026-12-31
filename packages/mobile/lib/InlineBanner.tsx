import { Pressable, StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { haptics } from "./haptics";
import { usePressFeedback } from "./pressFeedback";
import { retryDetail } from "./retryDetail";
import { Spinner } from "./Spinner";
import type { AppSymbolName, PlatformSymbol } from "./symbols";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { font, fontScaleCap, iconSize, radius, space, touchTarget, type } from "./tokens";

export type InlineBannerTone = "warning" | "danger" | "muted";

export type InlineBannerProps = {
	tone: InlineBannerTone;
	inComposer?: boolean;
	/** The leading status glyph, or `"busy"` for a state that is still in progress. */
	icon: AppSymbolName | PlatformSymbol | "busy";
	title: string;
	body?: string;
	/** While retrying, describe the work in place of the failure and its action. */
	progress?: string;
	/** The banner's main action. Without `onPress` it does nothing, as while it runs ("Retrying…"). */
	action?: string;
	/** What screen readers say for the action, when its visible text is not enough. */
	actionLabel?: string;
	onPress?(): void;
	secondary?: string;
	secondaryLabel?: string;
	onSecondary?(): void;
	/** Shows a close button. */
	onDismiss?(): void;
	/** `"alert"` announces the banner when it appears. */
	accessibilityRole?: "alert";
	accessibilityLabel?: string;
};

export function InlineBanner({ tone, inComposer, icon, title: heading, body, action: primary, progress, actionLabel, onPress, secondary, secondaryLabel, onSecondary, onDismiss, accessibilityRole, accessibilityLabel }: InlineBannerProps) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const title = progress ?? heading;
	const action = progress ? undefined : primary;
	const detail = progress ? undefined : retryDetail(title, body, action);
	const busy = icon === "busy" || !!progress;
	const centered = busy && !detail && !action && !secondary;
	const color = busy ? t.textSecondary : tone === "danger" ? t.red : tone === "warning" ? t.orange : t.textSecondary;
	const stack = Boolean((action && secondary) || ((action || secondary) && (detail || onDismiss)));
	const fullTitle = inComposer || (tone === "danger" && !detail && !action && !secondary && !onDismiss);
	const actions = <>
		{secondary ? <BannerAction label={secondary} accessibilityLabel={secondaryLabel} secondary onPress={onSecondary} /> : null}
		{action ? <BannerAction label={action} accessibilityLabel={actionLabel} onPress={onPress} /> : null}
	</>;
	return (
		<View style={[styles.banner, !inComposer && styles.inset, centered && styles.symmetric]}>
			<View style={[styles.row, onDismiss && (centered ? styles.progressInset : styles.withClose)]}>
				<View style={[styles.message, stack && styles.withActions, centered && styles.centered]}>
					<View style={styles.glyph}>
						{busy
							? <Spinner size={iconSize.sm} color={color} />
							: <AppSymbol name={icon} size={iconSize.sm} color={color} />}
					</View>
					<View style={centered ? styles.progressCopy : styles.copy}>
						<Text
							accessibilityRole={accessibilityRole ?? (inComposer ? "alert" : undefined)}
							accessibilityLabel={progress ?? accessibilityLabel ?? (detail ? `${title}. ${detail}` : undefined)}
							accessibilityLiveRegion={busy ? "polite" : undefined}
							style={[styles.title, centered && styles.centerText]} numberOfLines={fullTitle || centered ? undefined : 3} maxFontSizeMultiplier={fontScaleCap.body}
						>{title}</Text>
						{detail ? <Text accessible={false} importantForAccessibility="no" style={styles.body} numberOfLines={4} maxFontSizeMultiplier={fontScaleCap.body}>{detail}</Text> : null}
					</View>
				</View>
				{!stack ? actions : null}
			</View>
			{stack ? <View style={[styles.actions, !secondary && styles.singleAction]}>{actions}</View> : null}
			{onDismiss ? <BannerClose title={heading} onPress={onDismiss} /> : null}
		</View>
	);
}

function BannerAction({ label, accessibilityLabel, secondary, onPress }: { label: string; accessibilityLabel?: string; secondary?: boolean; onPress?(): void }) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	const disabled = !onPress;
	const retrying = disabled && label === "Retrying…";
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={accessibilityLabel}
			accessibilityState={retrying ? { disabled, busy: true } : { disabled }}
			disabled={disabled}
			android_ripple={feedback.android_ripple}
			onPress={() => { haptics.tap(); onPress?.(); }}
			style={({ pressed }) => [styles.action, pressed && feedback.pressed]}
		>
			<Text maxFontSizeMultiplier={fontScaleCap.body} style={[styles.actionText, retrying ? styles.retrying : secondary ? styles.secondary : styles.primary]}>{label}</Text>
		</Pressable>
	);
}

// Closing is housekeeping, not a moment worth a haptic.
function BannerClose({ title, onPress }: { title: string; onPress(): void }) {
	const styles = useThemedStyles(makeStyles);
	const t = useTheme();
	const feedback = usePressFeedback("icon");
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`Close: ${title}`}
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [styles.close, pressed && feedback.pressed]}
		>
			<AppSymbol name="close" size={iconSize.sm} color={t.textTertiary} />
		</Pressable>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	banner: { minHeight: touchTarget, justifyContent: "center", backgroundColor: t.bgElevated, borderRadius: radius.lg, borderCurve: "continuous", paddingLeft: space.md, paddingRight: space.xs },
	symmetric: { paddingLeft: space.md, paddingRight: space.md },
	progressInset: { paddingHorizontal: touchTarget - space.md },
	centered: { justifyContent: "center", alignItems: "center", paddingRight: 0 },
	progressCopy: { flexShrink: 1, minWidth: 0 },
	centerText: { textAlign: "center" },
	inset: { marginHorizontal: space.sm, marginVertical: space.xxs },
	row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: space.xs },
	message: { flexGrow: 1, flexShrink: 1, flexBasis: "55%", flexDirection: "row", gap: space.sm, paddingVertical: space.md, paddingRight: space.xs },
	withActions: { paddingBottom: space.xxs },
	glyph: { height: type.subheadline.lineHeight, justifyContent: "center" },
	copy: { flex: 1, minWidth: 0, gap: space.hair },
	title: { ...type.subheadline, fontFamily: font.medium, fontWeight: "500", color: t.textPrimary },
	body: { ...type.footnote, color: t.textSecondary },
	actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.xxs, paddingRight: space.xs, paddingBottom: space.xxs },
	singleAction: { justifyContent: "flex-start", paddingLeft: iconSize.sm + space.sm },
	action: { minWidth: touchTarget, minHeight: touchTarget, maxWidth: "100%", alignItems: "center", justifyContent: "center" },
	actionText: { ...type.subheadline, fontFamily: font.medium, fontWeight: "500", textAlign: "center", paddingVertical: space.xs, paddingHorizontal: space.md },
	primary: { color: t.accent, backgroundColor: t.accentTint, borderRadius: radius.md, overflow: "hidden" },
	secondary: { color: t.textSecondary },
	retrying: { color: t.textSecondary, paddingHorizontal: 0 },
	withClose: { paddingRight: touchTarget },
	close: { position: "absolute", right: 0, top: 0, width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
});

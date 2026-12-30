import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { ShimmerText } from "./chat/ShimmerText";
import { haptics } from "./haptics";
import { listAgeText, machineFreshness } from "./machineFreshness";
import { usePressFeedback } from "./pressFeedback";
import { useApp } from "./store";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { font, fontScaleCap, radius, space, type } from "./tokens";
import { FRESHNESS_TICK_MS } from "./useMachineFreshness";
import { useNow } from "./useNow";

/**
 * How old a list's rows are, at the end of its first heading, once they stop
 * updating. `hostId` names the machine every row is on; a list of several
 * machines' rows leaves it out and speaks only for the phone being offline,
 * as its rows and chips mark their own machine.
 *
 * Owns its clock, so only this redraws as the age ticks over.
 */
export function ListAge({ hostId, onRetry }: { hostId?: string; onRetry?: () => Promise<unknown> }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button", { tone: "neutral" });
	const app = useApp();
	const now = useNow(FRESHNESS_TICK_MS);
	const [retrying, setRetrying] = useState<string>();

	const host = hostId ? app.hostStates.find((item) => item.hostId === hostId) : undefined;
	// The selected machine's snapshot trails its polls (see readFleetFreshness).
	const syncedAt = (id: string, fallback: number) => app.getPrimaryLastSyncAt(id) ?? fallback;
	const lastSyncAt = host
		? syncedAt(host.hostId, host.lastSyncAt)
		: Math.max(0, ...app.hostStates.map((item) => syncedAt(item.hostId, item.lastSyncAt)));
	const freshness = host && machineFreshness({ ...host, lastSyncAt }, app.phoneNetwork, now);
	const kind = app.phoneOffline || app.linkHealth === "phone-offline" ? "offline"
		: freshness === "unreachable" ? (retrying === hostId ? "reconnecting" : "unreachable")
			: freshness === "lagging" ? "reconnecting"
				: undefined;
	if (!kind) return null;

	const text = listAgeText(kind, lastSyncAt, now);
	const retry = async () => {
		haptics.tap();
		setRetrying(hostId);
		try {
			await onRetry?.();
		} catch {
			// The heading goes back to the list's age.
		} finally {
			setRetrying((current) => (current === hostId ? undefined : current));
		}
	};
	return (
		<View style={styles.age} testID="list-age">
			<View accessible accessibilityLiveRegion="polite" accessibilityLabel={host ? `${host.name}: ${text}` : text} style={styles.copy}>
				{kind === "reconnecting"
					? <ShimmerText text={text} style={styles.text} color={t.textTertiary} highlight={t.textPrimary} active />
					: <Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.text}>{text}</Text>}
			</View>
			{kind === "unreachable" && onRetry ? (
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={host ? `Retry ${host.name}` : "Retry"}
					hitSlop={10}
					android_ripple={feedback.android_ripple}
					onPress={() => void retry()}
					style={({ pressed }) => [styles.retry, pressed && feedback.pressed]}
				>
					<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.retryText}>Retry</Text>
				</Pressable>
			) : null}
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		age: { flexDirection: "row", alignItems: "center", alignSelf: "flex-end", gap: space.sm, minHeight: 26, maxWidth: "100%" },
		copy: { flexShrink: 1, minWidth: 0 },
		text: { ...type.footnote, color: t.textTertiary, fontVariant: ["tabular-nums"] },
		retry: { justifyContent: "center", minHeight: 26, paddingHorizontal: space.md, borderRadius: radius.pill, overflow: "hidden", backgroundColor: t.bgElevated },
		retryText: { ...type.footnote, fontFamily: font.semibold, fontWeight: "600", color: t.textPrimary },
	});

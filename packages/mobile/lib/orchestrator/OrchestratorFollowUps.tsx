import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { DashboardSession } from "../api";
import { AppSymbol } from "../AppSymbol";
import { useOnScreen } from "../chat/useChatViewLease";
import { haptics } from "../haptics";
import { InlineBanner } from "../InlineBanner";
import { usePressFeedback } from "../pressFeedback";
import { Spinner } from "../Spinner";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, space, type } from "../tokens";
import { useForeground } from "../useForeground";
import type { OrchestratorBackend } from "./backend";
import { followUpRow, isReminder } from "./followUps";
import { useFollowUps } from "./useFollowUps";

/** An orchestrator's open reminders and watches, once it has any, each with a way to remove it. */
export function OrchestratorFollowUps({ backend, projectId, sessions, revision, readOnly }: { backend: OrchestratorBackend; projectId: string; sessions: readonly DashboardSession[]; revision?: string; readOnly: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("icon");
	const onScreen = useOnScreen();
	const foreground = useForeground();
	const followUps = useFollowUps({ backend, projectId, active: onScreen && foreground, revision, readOnly });
	const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
	const [error, setError] = useState<string>();
	const open = followUps.list?.filter((followUp) => followUp.status === "open") ?? [];
	const failed = followUps.error ? <InlineBanner tone="muted" icon="history" title="Couldn't load reminders and watches" body={followUps.error} action="Retry" onPress={followUps.read} accessibilityRole="alert" /> : null;
	if (!open.length) return failed;
	const remove = async (id: string) => {
		setError(undefined);
		setRemoving((current) => new Set(current).add(id));
		try {
			await followUps.remove?.(id);
			haptics.success();
		} catch (cause) {
			haptics.error();
			setError(cause instanceof Error ? cause.message : "Couldn't remove it.");
		} finally {
			setRemoving((current) => new Set([...current].filter((item) => item !== id)));
		}
	};
	return (
		<>
			<Text style={styles.section}>Reminders & watches</Text>
			{failed}
			{open.map((followUp) => {
				const { name, detail } = followUpRow(followUp, sessions.find((session) => session.id === followUp.workerSessionId)?.displayName ?? undefined);
				const busy = removing.has(followUp.id);
				return (
					<View key={followUp.id} testID={`details-follow-up-${followUp.id}`} style={styles.row}>
						<AppSymbol name={isReminder(followUp) ? "history" : "canWatch"} size={iconSize.sm} color={t.textTertiary} />
						<View accessible accessibilityLabel={`${name}. ${detail}`} style={styles.text}>
							<Text style={styles.name} numberOfLines={2}>{name}</Text>
							<Text style={styles.detail}>{detail}</Text>
						</View>
						{followUps.remove ? (
							<Pressable accessibilityRole="button" accessibilityLabel={`Remove ${name}`} accessibilityState={{ disabled: busy, busy }} disabled={busy} hitSlop={space.md} onPress={() => void remove(followUp.id)} android_ripple={feedback.android_ripple} style={({ pressed }) => pressed && feedback.pressed}>
								{busy ? <Spinner size={iconSize.sm} color={t.textTertiary} /> : <AppSymbol name="delete" size={iconSize.sm} color={t.textTertiary} />}
							</Pressable>
						) : null}
					</View>
				);
			})}
			{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
		</>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		section: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, marginTop: space.sm },
		row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: t.bgSurface },
		text: { flex: 1, minWidth: 0 },
		name: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		detail: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	});

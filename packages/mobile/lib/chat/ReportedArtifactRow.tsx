import { useRouter } from "expo-router";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { haptics } from "../haptics";
import { Feather } from "../icons";
import { usePressFeedback } from "../pressFeedback";
import { useAppSelector } from "../store";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, space, touchTarget, type } from "../tokens";
import type { ArtifactRef } from "./renderFrameModel";

/** The note a row shows when its session no longer lists the file; desktop shows the same. */
export const ARTIFACT_UNAVAILABLE = "This page is no longer in the session's artifacts.";

/**
 * Where a reported file is now: the path the session lists it at, found by the
 * reported path or, for a file renamed since, by that earlier path. undefined
 * when the list does not hold the file.
 */
export function listedArtifactPath(artifacts: readonly { path: string; previousPaths?: string[] }[] | undefined, path: string): string | undefined {
	return artifacts?.find((file) => file.path === path)?.path
		?? artifacts?.find((file) => file.previousPaths?.includes(path))?.path;
}

/**
 * Where an agent reported an HTML artifact mid-turn: one line naming it, not
 * the page, as desktop shows it. An artifact is a standalone document, so the
 * thread never frames it; the turn's artifact tiles preview it.
 *
 * A tap opens the artifact viewer where the file is now. The row is muted and
 * says the file is gone only when a session list read after the report still
 * does not hold it (a loaded session always has a list, empty or not). Until
 * such a read, as for a file reported since the last poll or a list restored
 * from the launch snapshot, the row opens the reported path.
 */
export function ReportedArtifactRow({ sessionId, artifact, reportedAt }: { sessionId: string; artifact: ArtifactRef; reportedAt?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const feedback = usePressFeedback("row");
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const reported = reportedAt ? Date.parse(reportedAt) : Number.NaN;
	const { path, unavailable } = useAppSelector((state) => {
		const listed = state.sessions?.find((session) => session.id === sessionId)?.artifacts;
		const resolved = listedArtifactPath(listed, artifact.path);
		const listedSinceReport = Number.isFinite(reported) && state.getLastSyncAt() > reported;
		return { path: resolved, unavailable: Boolean(listed && !resolved && listedSinceReport) };
	}, (a, b) => a.path === b.path && a.unavailable === b.unavailable);

	if (unavailable) {
		return (
			<View accessible accessibilityLabel={`Artifact ${artifact.name}. ${ARTIFACT_UNAVAILABLE}`} style={styles.row}>
				<Feather name="file-text" size={iconSize.xs} color={t.textTertiary} />
				<Text style={styles.mutedLabel}>Artifact</Text>
				<View style={styles.mutedText}>
					<Text numberOfLines={1} style={styles.mutedName}>{artifact.name}</Text>
					<Text numberOfLines={2} style={styles.note}>{ARTIFACT_UNAVAILABLE}</Text>
				</View>
			</View>
		);
	}

	return (
		<Pressable
			accessibilityRole="button"
			// The name is the row's visible text, so voice control finds it as it reads.
			accessibilityLabel={`Artifact ${artifact.name}`}
			accessibilityHint="Opens the artifact"
			android_ripple={feedback.android_ripple}
			onPress={() => {
				haptics.tap();
				router.push({ pathname: "/artifact/[sessionId]", params: { sessionId, path: path ?? artifact.path, hostId: currentHostId ?? undefined } });
			}}
			style={({ pressed }) => [styles.row, pressed && feedback.pressed]}
		>
			<Feather name="file-text" size={iconSize.xs} color={t.textTertiary} />
			<Text style={styles.label}>Artifact</Text>
			<Text numberOfLines={1} style={styles.name}>{artifact.name}</Text>
		</Pressable>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	row: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs },
	label: { fontFamily: "Geist_500Medium", color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	name: { flex: 1, fontFamily: "Geist_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	// Muted, not faint: the name and the note are what the reader needs here.
	mutedLabel: { fontFamily: "Geist_500Medium", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	mutedText: { flex: 1, minWidth: 0 },
	mutedName: { fontFamily: "Geist_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	note: { fontFamily: "Geist_400Regular", color: t.textSecondary, fontSize: type.caption1.fontSize, lineHeight: type.caption1.lineHeight },
});

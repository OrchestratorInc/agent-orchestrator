import { memo, useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { DashboardSession } from "./api";
import { AgentLogo } from "./AgentLogo";
import { sessionMachineIdentity } from "./hostedRows";
import { MachineIdentity } from "./MachineIdentity";
import { prLine, workerRowPresentation } from "./agentsView";
import { usePressFeedback } from "./pressFeedback";
import { toneColor } from "./prView";
import { statusVisual, type Theme } from "./theme";
import { rowDividerWidth } from "./divider";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { space, type } from "./tokens";

/**
 * An archived worker: a press opens its conversation read-only, and that screen
 * offers Restore. The row has no action of its own, so its time lines up with
 * the live rows' above.
 *
 * Deliberately not a WorkerListRow. A live row carries a native context menu (a
 * SwiftUI or Compose host on each platform), a swipe container and its gesture
 * handlers, and the archive is most of a long-running project's sessions:
 * opening it mounted a few hundred of those at once, which stalled the board and
 * could crash it. There is nothing to pin, rename or archive here, so none of
 * that is built: the row is one plain Pressable.
 */
export const ArchivedWorkerRow = memo(function ArchivedWorkerRow({
	session,
	projectName,
	nowBucket: _nowBucket,
	onOpen,
	showMachine = true,
}: {
	session: DashboardSession;
	projectName?: string;
	/** The current minute, so a memoised row still updates its relative timestamp. */
	nowBucket: number;
	/** Opens the archived conversation, read-only. */
	onOpen(session: DashboardSession): void;
	/** Off when the page already names the one machine every row is on. */
	showMachine?: boolean;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const row = workerRowPresentation(t, session, projectName);
	const visual = statusVisual(t, session.status);
	const prs = prLine(session);
	const details = prs?.text ?? row.branch ?? "";
	const machine = useMemo(() => showMachine ? sessionMachineIdentity(session) : undefined, [session, showMachine]);
	const rowFeedback = usePressFeedback("row");

	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`${row.title}. ${visual.label}. ${row.project}.`}
			android_ripple={rowFeedback.android_ripple}
			onPress={() => onOpen(session)}
			style={({ pressed }) => [styles.shell, pressed && rowFeedback.pressed]}
		>
			<View style={styles.eyebrow}>
				<AgentLogo harness={session.harness} size={14} />
				<Text style={styles.project} numberOfLines={1}>
					{row.project}
				</Text>
				<Text
					style={[styles.trailing, { color: row.trailingKind === "status" ? visual.color : t.textTertiary }]}
					numberOfLines={1}
				>
					{row.trailing}
				</Text>
			</View>
			<Text style={styles.title} numberOfLines={1}>
				{row.title}
			</Text>
			{details || machine ? (
				<View style={styles.metadata}>
					{prs ? (
						// One Text of nested spans, each lifecycle group in its own
						// color, so the line still truncates with a single ellipsis.
						<Text style={styles.details} numberOfLines={1}>
							{prs.segments.map((segment, index) => (
								<Text key={index} style={segment.tone ? { color: toneColor(t, segment.tone) } : undefined}>
									{segment.text}
								</Text>
							))}
						</Text>
					) : details ? (
						<Text style={styles.details} numberOfLines={1}>
							{details}
						</Text>
					) : <View style={styles.metadataSpacer} />}
					{machine ? <MachineIdentity testID="archived-machine-identity" name={machine.name} appearance={machine.appearance} style={styles.machineIdentity} /> : null}
				</View>
			) : null}
		</Pressable>
	);
});

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		// The same side padding as a live row, so the board keeps one edge across Archive.
		shell: {
			minHeight: 76,
			justifyContent: "center",
			gap: space.hair,
			paddingHorizontal: space.lg,
			paddingVertical: space.sm,
			borderBottomWidth: rowDividerWidth,
			borderBottomColor: t.borderDefault,
			backgroundColor: t.bgBase,
		},
		eyebrow: { flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: type.footnote.lineHeight },
		project: { fontFamily: "DMSans_500Medium", flex: 1, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
		trailing: { fontFamily: "DMSans_500Medium", flexShrink: 0, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500", fontVariant: ["tabular-nums"] },
		title: { fontFamily: type.headline.fontFamily, color: t.textPrimary, fontSize: type.headline.fontSize, lineHeight: type.headline.lineHeight, fontWeight: type.headline.fontWeight },
		metadata: { minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm },
		metadataSpacer: { flex: 1 },
		details: { flex: 1, minWidth: 0, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontFamily: t.fontMono },
		machineIdentity: { maxWidth: "52%", marginLeft: "auto" },
	});

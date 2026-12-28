import { useIsFocused } from "expo-router";
import { memo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { FreshnessDot } from "../FreshnessDot";
import { freshnessAccessibilityLabel, freshnessTone, machineBlocks, machineIssueTitle, type MachineFreshness, type MachineIssue } from "../machineFreshness";
import { relativeTime } from "../notificationView";
import { spokenAge } from "../workerRowPullRequest";
import { Spinner } from "../Spinner";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { gutter, iconSize, space, type } from "../tokens";
import { QuestionMark } from "./QuestionMark";
import { UnreadCount } from "./UnreadCount";
import { WorkingOrchestratorFace } from "./WorkingOrchestratorFace";
import type { OrchestratorListRow as Entry } from "./orchestratorList";

const FACE = 40;

/**
 * One orchestrator in the Projects tab, as a messaging app lists a contact:
 * its face, its name, the last thing said, and when, or what it is doing.
 */
export const OrchestratorListRow = memo(function OrchestratorListRow({ entry, showMachine, busy = false, freshness, issue, onOpen, onLongPress }: {
	entry: Entry;
	showMachine: boolean;
	/** Its chat is being opened. */
	busy?: boolean;
	/** Its machine's freshness, for the dot beside the machine's name. */
	freshness?: MachineFreshness;
	/** What stops its machine: its state is then the last one heard. */
	issue?: MachineIssue;
	onOpen(entry: Entry): void;
	onLongPress?(entry: Entry): void;
}) {
	const t = useTheme();
	const focused = useIsFocused();
	const styles = useThemedStyles(makeStyles);
	const time = entry.at ? relativeTime(entry.at) : "";
	const working = entry.state === "working" && !issue;
	const needsYou = entry.state === "needs-you";
	const machine = showMachine ? entry.row.project.hostName : undefined;
	const label = [entry.name, machine && `on ${machine}`, issue ? machineIssueTitle(issue) : machine && freshnessAccessibilityLabel(freshness), entry.unread ? `${entry.unread} unread` : undefined, working ? "Working" : needsYou ? "Needs you" : undefined, entry.preview.replace(/[.。]+$/, ""), time && `Updated ${spokenAge(time)}`].filter(Boolean).join(". ");
	return (
		<Pressable
			testID={`orchestrator-row-${entry.row.project.id}`}
			accessibilityRole="button"
			accessibilityLabel={label}
			accessibilityState={{ disabled: busy, busy }}
			disabled={busy}
			onPress={() => onOpen(entry)}
			onLongPress={onLongPress ? () => onLongPress(entry) : undefined}
			accessibilityActions={onLongPress ? [{ name: "details", label: "Details" }] : undefined}
			onAccessibilityAction={onLongPress ? (event) => { if (event.nativeEvent.actionName === "details") onLongPress(entry); } : undefined}
			style={({ pressed }) => [styles.row, pressed && styles.pressed]}
		>
			<View style={[styles.face, entry.state === "off" && styles.faceOff]}>
				<WorkingOrchestratorFace look={entry.look} character={entry.character} size={FACE} working={focused && working} />
				{working ? <View testID="orchestrator-row-dot" style={styles.dot} /> : null}
				{needsYou ? <View style={styles.question}><QuestionMark size={23} halo={t.bgBase} testID="orchestrator-row-question" /></View> : null}
			</View>
			<View style={[styles.body, machineBlocks(issue) && styles.lastKnown]}>
				<View style={styles.line}>
					<Text style={[styles.name, entry.unread && styles.strong]} numberOfLines={1}>{entry.name}</Text>
					{machine ? <View style={styles.machineLine}><Text style={styles.machine} numberOfLines={1}>{machine}</Text><FreshnessDot tone={freshnessTone(freshness)} testID="orchestrator-row-freshness" /></View> : null}
					<View style={styles.trailing}>
						{busy ? <Spinner size={iconSize.sm} testID="orchestrator-row-busy" />
							: working ? <Text style={[styles.time, styles.working]}>Working</Text>
							: time ? <Text style={[styles.time, entry.unread && styles.timeUnread]}>{time}</Text> : null}
					</View>
				</View>
				<View style={styles.previewLine}>
					<Text style={[styles.preview, entry.unread && styles.previewUnread]} numberOfLines={1}>{entry.preview}</Text>
					{entry.unread ? <UnreadCount label={entry.unread} testID="orchestrator-row-unread" /> : null}
				</View>
			</View>
		</Pressable>
	);
});

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		row: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: gutter, paddingVertical: space.sm },
		pressed: { backgroundColor: t.bgElevated },
		face: { width: FACE, height: FACE },
		faceOff: { opacity: 0.5 },
		lastKnown: { opacity: 0.55 },
		dot: { position: "absolute", right: -1, bottom: -1, width: 11, height: 11, borderRadius: 5.5, borderWidth: 2, borderColor: t.bgBase, backgroundColor: t.green },
		question: { position: "absolute", top: -7, right: -9 },
		body: { flex: 1, minWidth: 0, gap: 2 },
		line: { flexDirection: "row", alignItems: "baseline", gap: space.sm },
		name: { fontFamily: "DMSans_500Medium", flexShrink: 1, color: t.textPrimary, fontSize: 16, lineHeight: 22, fontWeight: "500", letterSpacing: -0.15 },
		strong: { fontFamily: "DMSans_600SemiBold", fontWeight: "600" },
		// Reversed: the line sits on the first child's baseline, which must be the name's and not the dot's.
		machineLine: { flexDirection: "row-reverse", alignItems: "center", gap: space.xs, flexShrink: 2, minWidth: 0 },
		machine: { fontFamily: "DMSans_400Regular", flexShrink: 1, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		trailing: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0, marginLeft: "auto", alignSelf: "center" },
		time: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontVariant: ["tabular-nums"] },
		working: { color: t.green },
		timeUnread: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary },
		previewLine: { flexDirection: "row", alignItems: "center", gap: space.sm },
		preview: { flex: 1, minWidth: 0, fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		previewUnread: { color: t.textSecondary },
	});

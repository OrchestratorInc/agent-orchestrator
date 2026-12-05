import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import Svg, { Path } from "react-native-svg";
import { OrchestratorIcon } from "./orchestrator-icon";
import {
	orchestratorButtonCopy,
	orchestratorStatus,
	projectBlockerLine,
	projectCardSummary,
	type ProjectPageStats,
	type OrchestratorProjectRow,
} from "./orchestratorView";
import type { DashboardSession } from "./api";
import { LatticeCometLoader } from "./chat/LatticeCometLoader";
import { ProjectIcon } from "./ProjectIcon";
import { relativeTime } from "./notificationView";
import { workerRowIndicator } from "./workerRowMarker";
import { statusVisual, type Theme } from "./theme";
import type { HostedProjectRow } from "./hostedRows";
import type { HostSnapshot } from "./otherHosts";
import { rowDividerWidth } from "./divider";
import { usePressFeedback } from "./pressFeedback";
import { Spinner } from "./Spinner";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { fontScaleCap, iconSize, radius, space, touchTarget, type } from "./tokens";
import { Dot } from "./ui";
import { MachineAvatar, MachineIdentity } from "./MachineIdentity";
import { freshnessAccessibilityLabel, type MachineFreshness } from "./machineFreshness";
import { machineAppearance } from "./machineAppearance";

/** The trailing button's side: smaller than a row's text block, so the name leads. */
const PILL_SIZE = 32;
/** The glyph inside it. */
const GLYPH_SIZE = 16;
/** Reaches the platform's touch target around a button drawn smaller than it. */
const PILL_HIT_SLOP = (touchTarget - PILL_SIZE) / 2;

/**
 * One project on the Projects page, as clean as a worker row: its icon (the
 * repository owner's avatar, as on the desktop), its name with the machine it
 * runs on under it, and at its end how many of its workers are working (the
 * board's lattice) and how many are not (its quiet ring). Pressed anywhere, it
 * opens the project, whose page holds the orchestrator.
 */
export function ProjectCard({
	row,
	busy = false,
	freshness,
	onOpenProject,
	shared,
}: {
	row: HostedProjectRow;
	/** Its orchestrator is starting or resuming: a spinner stands in for the counts. */
	busy?: boolean;
	/** The project's machine's freshness: the row dims once it can't be reached, as a worker row does. */
	freshness?: MachineFreshness;
	onOpenProject: (row: OrchestratorProjectRow) => void;
	/**
	 * Set on a project someone in another organization shared with this
	 * person: who shared it, in place of the machine at the row's end.
	 */
	shared?: { lines: string[] };
}) {
	const styles = useThemedStyles(makeStyles);
	const t = useTheme();
	const counts = projectWorkerCounts(row.workers);
	// When it last changed, as a worker row dates itself.
	const updated = row.activityAt ? relativeTime(row.activityAt) : "";
	const appearance = machineAppearance({ id: row.project.hostId, name: row.project.hostName, appearance: row.project.hostAppearance });
	return (
		<TrailingActionRow
			style={styles.row}
			bodyStyle={styles.body}
			divider={false}
			accessibilityLabel={[
				row.project.name,
				...(shared?.lines ?? []),
				shared ? null : [`${row.project.hostName} machine`, freshnessAccessibilityLabel(freshness)].filter(Boolean).join(", "),
				counts.needsYou + counts.working ? `${counts.needsYou + counts.working} active` : null,
				counts.idle ? `${counts.idle} idle` : null,
				counts.needsYou + counts.working + counts.idle === 0 ? "No workers" : null,
				updated ? `updated ${updated}` : null,
			].filter(Boolean).join(", ")}
			accessibilityHint="Opens the project's orchestrator"
			disabled={busy}
			onPress={() => onOpenProject(row)}
		>
			<View style={[styles.content, freshness === "unreachable" && styles.lastKnown]}>
				<ProjectIcon hostId={row.project.hostId} projectId={row.project.id} name={row.project.name} />
				<View style={styles.text}>
					<Text style={styles.project} numberOfLines={1}>{row.project.name}</Text>
					{/* How its workers are doing, in the board's marks: active (working or needing you), then idle. */}
					<View style={styles.counts}>
						{busy ? <Spinner size={iconSize.xs} color={t.textTertiary} accessibilityLabel="Starting the orchestrator" /> : null}
						{!busy && counts.needsYou + counts.working ? (
							<View testID="project-working" style={styles.count}>
								<LatticeCometLoader color={t.orange} />
								<Text style={styles.countText}>{counts.needsYou + counts.working}</Text>
							</View>
						) : null}
						{!busy && counts.idle ? (
							<View testID="project-idle" style={styles.count}>
								<View style={styles.ring} />
								<Text style={styles.countText}>{counts.idle}</Text>
							</View>
						) : null}
						{!busy && counts.needsYou + counts.working + counts.idle === 0 ? <Text style={styles.noWorkers}>No workers</Text> : null}
					</View>
				</View>
				{/* When it last changed, over where it runs, at the row's end. */}
				<View style={styles.side}>
					{updated ? <Text testID="project-updated" style={styles.updated} numberOfLines={1}>{updated}</Text> : null}
					{shared ? (
						<Text testID="shared-project-by" style={styles.machineName} numberOfLines={1}>{shared.lines[0]}</Text>
					) : (
						<View testID="project-machine-identity" style={styles.machine}>
							<MachineAvatar appearance={appearance} size={13} color={t.textTertiary} />
							<Text style={styles.machineName} numberOfLines={1}>{row.project.hostName}</Text>
						</View>
					)}
				</View>
			</View>
		</TrailingActionRow>
	);
}

/**
 * A project's live workers, split as the board's marks split them: those that
 * need you (its red alert), those working (the lattice), and the rest.
 */
export function projectWorkerCounts(workers: readonly DashboardSession[]): { needsYou: number; working: number; idle: number } {
	let needsYou = 0;
	let working = 0;
	for (const worker of workers) {
		const indicator = workerRowIndicator(worker);
		if (indicator === "attention") needsYou++;
		else if (indicator === "working") working++;
	}
	return { needsYou, working, idle: workers.length - needsYou - working };
}

/**
 * A row that is one control, with a second control at its trailing end. The
 * whole row presses, ripple and highlight included: with only the text block
 * pressable, a tap beside the button or below the text did nothing. The button
 * is nested inside and takes its own touches; a screen reader, which hears the
 * row as one element, reaches it as the row's custom action.
 *
 * The trailing slot takes only the width its control needs: at a large text
 * size the body narrows instead of running under it. A footer runs the row's
 * full width under both.
 */
function TrailingActionRow({
	style,
	bodyStyle,
	accessibilityLabel,
	accessibilityHint,
	disabled,
	onPress,
	trailing,
	trailingAction,
	footer,
	divider = true,
	children,
}: {
	style: StyleProp<ViewStyle>;
	bodyStyle: StyleProp<ViewStyle>;
	accessibilityLabel: string;
	accessibilityHint?: string;
	disabled?: boolean;
	onPress: () => void;
	trailing?: ReactNode;
	/** What the trailing control does, for a screen reader. */
	trailingAction?: { label: string; onPress(): void };
	footer?: ReactNode;
	/** The inset rule under the row; the Projects list's rows go without, as worker rows do. */
	divider?: boolean;
	children: ReactNode;
}) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={accessibilityLabel}
			accessibilityHint={accessibilityHint}
			accessibilityState={disabled ? { disabled } : undefined}
			accessibilityActions={trailingAction ? [{ name: "activate" }, { name: "trailing", label: trailingAction.label }] : undefined}
			onAccessibilityAction={(event) => {
				if (event.nativeEvent.actionName === "trailing") trailingAction?.onPress();
				else if (!disabled) onPress();
			}}
			disabled={disabled}
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [style, pressed && feedback.pressed]}
		>
			<View style={styles.trailingRow}>
				<View style={[styles.trailingBody, bodyStyle, footer ? styles.bodyAboveFooter : null]}>{children}</View>
				{/* Moved down by what the body gave up, so the button stays level with
				    the same two lines on every row. */}
				{trailing ? <View style={[styles.trailingSlot, footer ? styles.slotAboveFooter : null]}>{trailing}</View> : null}
			</View>
			{footer ? <View style={styles.footer}>{footer}</View> : null}
			{divider ? <View style={styles.divider} /> : null}
		</Pressable>
	);
}

const PLAY_PATH = "M7.5 5.9v12.2a1.6 1.6 0 0 0 2.45 1.36l9.6-6.1a1.6 1.6 0 0 0 0-2.72l-9.6-6.1A1.6 1.6 0 0 0 7.5 5.9Z";

/**
 * The orchestrator's round button at a row's end: a play button to start or
 * resume it, and the orchestrator's own mark once it runs and opens. Not a
 * chevron: at a row's end a chevron reads as "open this row", and the row
 * opens the project.
 */
function OrchestratorPill({
	row,
	busy,
	onPress,
}: {
	row: OrchestratorProjectRow;
	busy: boolean;
	onPress: (row: OrchestratorProjectRow) => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const copy = orchestratorButtonCopy(row, busy);
	const live = copy.running;
	// One quiet fill for both faces: a solid accent disc outweighed the name.
	const ink = t.textPrimary;
	const feedback = usePressFeedback("button", { tone: "neutral" });
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`${copy.label}, ${row.project.name}`}
			accessibilityState={{ busy, disabled: busy }}
			disabled={busy}
			hitSlop={PILL_HIT_SLOP}
			android_ripple={feedback.android_ripple}
			onPress={() => onPress(row)}
			style={({ pressed }) => [styles.pill, pressed && feedback.pressed]}
		>
			{busy
				? <Spinner size={iconSize.sm} color={ink} />
				: <OrchestratorGlyph live={live} color={ink} />}
		</Pressable>
	);
}

/**
 * The button's glyph, drawn rather than taken from the symbol font: Material's
 * play came out thin and sharp at this size, so it is a solid play with rounded
 * corners. A running orchestrator shows the mark it has on the desktop.
 */
function OrchestratorGlyph({ live, color }: { live: boolean; color: string }) {
	if (live) return <OrchestratorIcon size={GLYPH_SIZE} color={color} />;
	return (
		<Svg width={GLYPH_SIZE} height={GLYPH_SIZE} viewBox="0 0 24 24">
			<Path d={PLAY_PATH} fill={color} />
		</Svg>
	);
}

/** The machine owning a project route, shown as quiet context in its header. */
export function ProjectMachineIndicator({
	hostId,
	hosts,
	freshness,
}: {
	hostId: string | undefined;
	hosts: readonly Pick<HostSnapshot, "hostId" | "name" | "appearance">[];
	freshness?: MachineFreshness;
}) {
	const styles = useThemedStyles(makeStyles);
	const host = hosts.find((candidate) => candidate.hostId === hostId);
	if (!host) return null;
	// Accessible on its own: nothing else in the header says which machine this is or how it is doing.
	return <MachineIdentity name={host.name} appearance={host.appearance} freshness={freshness} accessible style={styles.projectMachineIdentity} testID="project-machine-identity" />;
}

/**
 * The top of a project page: a strip of counts for the overview, then the
 * orchestrator — its state and what it reports — as a card above the workers.
 * Drawn flat like the rows beneath it, nothing said it opened anything; the
 * card sets it apart as the one thing to open, and ends in a chevron, or in the
 * pill that starts or resumes it.
 */
export function ProjectPageHeader({
	row,
	stats,
	busy,
	onPress,
}: {
	row: OrchestratorProjectRow;
	stats: ProjectPageStats;
	busy: boolean;
	onPress: (row: OrchestratorProjectRow) => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const status = orchestratorStatus(t, row.link);
	const tiles: { label: string; value: number; color?: string }[] = [
		{ label: "Workers", value: stats.workers },
		{ label: "Needs you", value: stats.needsYou, color: stats.needsYou ? t.amber : undefined },
		{ label: "Ready", value: stats.ready },
		{ label: "Archived", value: stats.archived },
	// A strip of zeros says nothing: past the worker count, only what is there.
	].filter((tile, index) => index === 0 || tile.value > 0);
	return (
		<View>
			<View style={styles.stats} accessible accessibilityLabel={tiles.map((tile) => `${tile.value} ${tile.label}`).join(", ")}>
				{tiles.map((tile) => (
					<View key={tile.label} style={styles.stat}>
						<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.statValue, tile.color ? { color: tile.color } : null]}>
							{tile.value}
						</Text>
						<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.statLabel} numberOfLines={1}>
							{tile.label}
						</Text>
					</View>
				))}
			</View>

			{/* The whole card opens the orchestrator; the pill starts or resumes one. */}
			<TrailingActionRow
				style={styles.orchestratorCard}
				bodyStyle={styles.orchestratorBody}
				accessibilityLabel={`${orchestratorButtonCopy(row, busy).label}, ${status.label}, ${row.detail}`}
				disabled={busy}
				onPress={() => onPress(row)}
				trailing={<OrchestratorPill row={row} busy={busy} onPress={onPress} />}
			>
				{/* The worker row's three lines — eyebrow, title, detail — so the
				    orchestrator reads as one of the rows below. */}
				<View style={styles.orchestratorEyebrow}>
					<OrchestratorIcon size={14} color={t.textSecondary} />
					<Text style={styles.orchestratorEyebrowText} numberOfLines={1}>
						{row.link?.harness || "Orchestrator"}
					</Text>
				</View>
				<Text style={styles.orchestratorTitle} numberOfLines={1}>
					Orchestrator
				</Text>
				<View style={styles.summaryRow}>
					<Dot color={status.color} size={6} breathing={status.breathing} />
					<Text style={[styles.summaryStrong, styles.statusLabel, { color: status.color }]} numberOfLines={1}>
						{status.label}
					</Text>
					<Text style={styles.summary} numberOfLines={1}>
						{` · ${row.detail}`}
					</Text>
				</View>
			</TrailingActionRow>
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		// A flat row like a worker row: no card and no divider.
		row: { backgroundColor: t.bgBase },
		body: { minHeight: 64, paddingLeft: space.lg, paddingVertical: space.md },
		bodyAboveFooter: { paddingBottom: space.hair },
		slotAboveFooter: { paddingTop: space.md - space.hair },
		footer: { paddingHorizontal: space.lg, paddingBottom: space.md },
		trailingRow: { flexDirection: "row", alignItems: "stretch" },
		trailingBody: { flex: 1, minWidth: 0, justifyContent: "center" },
		// Centred on the row whatever its height, and never narrower than its pill.
		trailingSlot: { flexShrink: 0, justifyContent: "center", paddingLeft: space.md, paddingRight: space.lg },
		divider: { marginLeft: space.lg, height: rowDividerWidth, backgroundColor: t.borderSubtle },

		// Icon, name over machine, and the counts at the end, centred on one another.
		content: { flexDirection: "row", alignItems: "center", gap: space.md, paddingRight: space.lg },
		lastKnown: { opacity: 0.5 },
		text: { flex: 1, minWidth: 0, gap: 1 },
		project: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: 16, lineHeight: 21, fontWeight: "500", letterSpacing: -0.15 },
		side: { alignItems: "flex-end", gap: 1, flexShrink: 1, maxWidth: "40%" },
		updated: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.footnote.fontSize, lineHeight: 21, fontVariant: ["tabular-nums"] },
		machine: { flexDirection: "row", alignItems: "center", gap: 4, minWidth: 0 },
		machineName: { fontFamily: "DMSans_400Regular", flexShrink: 1, color: t.textTertiary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		counts: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 20 },
		noWorkers: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		count: { flexDirection: "row", alignItems: "center", gap: 5 },
		countText: { fontFamily: "DMSans_500Medium", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, fontWeight: "500", fontVariant: ["tabular-nums"] },
		// A solid quiet dot for the idle workers.
		ring: { width: 8, height: 8, borderRadius: 4, backgroundColor: t.textFaint },
		projectMachineIdentity: { maxWidth: 132, flexShrink: 1 },

		summaryRow: { flexDirection: "row", alignItems: "center", minWidth: 0 },
		summaryStrong: { fontFamily: "DMSans_600SemiBold", flexShrink: 0, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "600" },
		statusLabel: { marginLeft: space.xs },
		summary: { fontFamily: "DMSans_400Regular", flexShrink: 1, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },

		blockerRow: { flexDirection: "row", alignItems: "center", minWidth: 0 },
		blocker: { fontFamily: "DMSans_400Regular", flexShrink: 0, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		blockerReason: { fontFamily: "DMSans_500Medium", flexShrink: 0, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
		blockerWorker: { fontFamily: "DMSans_400Regular", flexShrink: 1, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },

		// A soft filled circle on the page, as the old labelled pill was filled;
		// `overflow` keeps the Android ripple inside it.
		pill: { width: PILL_SIZE, height: PILL_SIZE, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, overflow: "hidden", backgroundColor: t.bgElevated },

		stats: { flexDirection: "row", marginHorizontal: space.lg, marginTop: space.xxs, borderTopWidth: rowDividerWidth, borderBottomWidth: rowDividerWidth, borderColor: t.borderSubtle },
		stat: { flex: 1, alignItems: "center", paddingVertical: space.sm, gap: space.none },
		statValue: { color: t.textPrimary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", fontFamily: t.fontMono, fontVariant: ["tabular-nums"] },
		statLabel: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		// A filled card with no outline or shadow, as a Settings group is
		// (DESIGN.md); `overflow` keeps the Android ripple inside its corners.
		orchestratorCard: { minHeight: 76, marginHorizontal: space.lg, marginTop: space.md, marginBottom: space.sm, borderRadius: radius.lg, borderCurve: "continuous", overflow: "hidden", backgroundColor: t.bgElevated },
		orchestratorBody: { paddingLeft: space.lg, paddingVertical: space.sm, gap: space.hair },
		orchestratorEyebrow: { flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: type.footnote.lineHeight },
		orchestratorEyebrowText: { fontFamily: "DMSans_500Medium", flex: 1, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
		orchestratorTitle: { fontFamily: type.headline.fontFamily, color: t.textPrimary, fontSize: type.headline.fontSize, lineHeight: type.headline.lineHeight, fontWeight: type.headline.fontWeight },
	});

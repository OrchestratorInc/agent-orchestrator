import { memo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import Svg, { Path } from "react-native-svg";
import { OrchestratorIcon } from "./orchestrator-icon";
import {
	orchestratorButtonCopy,
	orchestratorIssueLine,
	orchestratorStatus,
	projectBlockerLine,
	projectCardSummary,
	type ProjectPageStats,
	type OrchestratorProjectRow,
} from "./orchestratorView";
import { statusVisual, type Theme } from "./theme";
import type { HostedProjectRow } from "./hostedRows";
import type { HostSnapshot } from "./otherHosts";
import { rowDividerWidth } from "./divider";
import { usePressFeedback } from "./pressFeedback";
import { Spinner } from "./Spinner";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { fontScaleCap, iconSize, radius, space, stateOpacity, touchTarget, type } from "./tokens";
import { Dot } from "./ui";
import { MachineIdentity } from "./MachineIdentity";
import { freshnessAccessibilityLabel, type MachineFreshness, type MachineIssue } from "./machineFreshness";
import { haptics } from "./haptics";
import { ShimmerText } from "./chat/ShimmerText";
import { machineAppearance } from "./machineAppearance";
import { AppSymbol } from "./AppSymbol";

/** The trailing button's side. */
const PILL_SIZE = 40;
/** The glyph inside it. */
const GLYPH_SIZE = 20;
/** Reaches the platform's touch target around a button drawn smaller than it. */
const PILL_HIT_SLOP = (touchTarget - PILL_SIZE) / 2;

/**
 * One project on the Projects page: who it is, how its fleet is doing, and the
 * way into its orchestrator.
 *
 * A flat row with a divider, like a worker row, rather than a card: the two
 * lists read as one app. Pressed anywhere, it opens the project page. At its
 * end a round button starts or resumes the orchestrator (play), or opens a
 * running one (the orchestrator's mark): a labelled pill outweighed the
 * project's name.
 *
 * The name has the body's full width; everything else is one quiet line under
 * it, plus the blocker on a row that needs attention.
 */
export const ProjectCard = memo(function ProjectCard({
	row,
	busy,
	showMachine = true,
	freshness,
	issue,
	onOpenProject,
	onOrchestrator,
	onRetry,
	shared,
}: {
	row: HostedProjectRow;
	busy: boolean;
	/**
	 * Set on a project someone in another organization shared with this
	 * person: who shared it and through which teams. Marked as the desktop
	 * marks it, a quiet people glyph after the name, and the lines in place
	 * of the machine. A guest opens a running orchestrator but never starts
	 * one, so the button shows only while one runs.
	 */
	shared?: { lines: string[] };
	/** Off when one machine is paired: it would repeat the same name on every row. */
	showMachine?: boolean;
	/** The project's machine's freshness, for the dot beside its name. */
	freshness?: MachineFreshness;
	/** What stops the project's machine. */
	issue?: MachineIssue;
	onOpenProject: (row: OrchestratorProjectRow) => void;
	onOrchestrator: (row: OrchestratorProjectRow) => void;
	/** Reaches for the project's machine again. */
	onRetry?: (row: OrchestratorProjectRow) => Promise<unknown>;
}) {
	const styles = useThemedStyles(makeStyles);
	const t = useTheme();
	const status = orchestratorStatus(t, row.link);
	const summary = projectCardSummary(row);
	const blocker = projectBlockerLine(row);
	const blockerColor = blocker ? statusVisual(t, blocker.status).color : undefined;
	const control = useOrchestratorControl(row, busy, issue, onOrchestrator, onRetry);
	const buttonShown = !shared || row.action === "open";
	const issueLine = control.issue && orchestratorIssueLine(row, control.issue, status.label);
	// The line about starting one names the machine itself, except while the phone is offline.
	const namesMachine = Boolean(issueLine) && row.action !== "open" && control.issue?.kind !== "offline";
	return (
		<TrailingActionRow
			style={styles.row}
			bodyStyle={styles.body}
			accessibilityLabel={[
				row.project.name,
				...(shared?.lines ?? []),
				showMachine && !shared ? [`${row.project.hostName} machine`, freshnessAccessibilityLabel(freshness)].filter(Boolean).join(", ") : null,
				issueLine || `orchestrator ${status.label}`,
				summary.workers,
				blocker ? `${blocker.reason}: ${blocker.worker}` : null,
			].filter(Boolean).join(", ")}
			accessibilityHint="Opens the project"
			onPress={() => onOpenProject(row)}
			trailingAction={buttonShown && !control.disabled ? { label: control.label, onPress: control.press } : undefined}
			trailing={buttonShown ? <OrchestratorPill name={row.project.name} control={control} /> : undefined}
			footer={blocker ? (
				// Under the pill rather than beside it, so the worker's name has the
				// row's width. The reason comes first, in the colour the worker's own
				// row gives it, so it survives the ellipsis; the name is what gives way.
				<View style={styles.blockerRow}>
					<Text style={[styles.blockerReason, { color: blockerColor }]} numberOfLines={1}>
						{blocker.reason}
					</Text>
					<Text style={styles.blockerWorker} numberOfLines={1}>
						{` · ${blocker.worker}`}
					</Text>
					{blocker.age ? (
						<Text style={styles.blocker} numberOfLines={1}>
							{` · ${blocker.age}`}
						</Text>
					) : null}
				</View>
			) : undefined}
		>
			<View style={styles.nameRow}>
				<Text style={[styles.project, styles.nameText]} numberOfLines={1}>
					{row.project.name}
				</Text>
				{shared ? <AppSymbol testID="shared-project-mark" name="shared" size={13} color={t.textFaint} /> : null}
			</View>

			{/* The orchestrator's state, the fleet's size, and where it runs. */}
			<View style={[styles.summaryRow, showMachine && styles.summaryRowWithMachine]}>
				<OrchestratorStateLine status={status} detail={summary.workers} issue={control.issue} issueLine={issueLine} />
				{shared ? (
					<Text testID="shared-project-by" style={[styles.summary, styles.sharedBy]} numberOfLines={1}>
						{shared.lines[0]}
					</Text>
				) : showMachine && !namesMachine ? (
					<MachineIdentity
						name={row.project.hostName}
						appearance={machineAppearance({ id: row.project.hostId, name: row.project.hostName, appearance: row.project.hostAppearance })}
						freshness={freshness}
						style={styles.machineIdentity}
					/>
				) : null}
			</View>
		</TrailingActionRow>
	);
});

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
				<View testID="trailing-row-body" style={[styles.trailingBody, bodyStyle, trailing ? null : styles.bodyAlone, footer ? styles.bodyAboveFooter : null]}>{children}</View>
				{/* Moved down by what the body gave up, so the button stays level with
				    the same two lines on every row. */}
				{trailing ? <View style={[styles.trailingSlot, footer ? styles.slotAboveFooter : null]}>{trailing}</View> : null}
			</View>
			{footer ? <View style={styles.footer}>{footer}</View> : null}
			<View style={styles.divider} />
		</Pressable>
	);
}

const PLAY_PATH = "M7.5 5.9v12.2a1.6 1.6 0 0 0 2.45 1.36l9.6-6.1a1.6 1.6 0 0 0 0-2.72l-9.6-6.1A1.6 1.6 0 0 0 7.5 5.9Z";

type OrchestratorControl = {
	label: string;
	face: "play" | "open" | "retry";
	busy: boolean;
	disabled: boolean;
	press(): void;
	/** What stops the machine now: reconnecting while its Retry runs. */
	issue?: MachineIssue;
};

/**
 * What the orchestrator's button does. Starting one takes its machine, so while
 * that can't be reached the button reaches for it instead, and it is off while
 * the phone is offline. Opening a running one always works.
 */
function useOrchestratorControl(
	row: OrchestratorProjectRow,
	busy: boolean,
	issue: MachineIssue | undefined,
	onPress: (row: OrchestratorProjectRow) => void,
	onRetry: ((row: OrchestratorProjectRow) => Promise<unknown>) | undefined,
): OrchestratorControl {
	const [retrying, setRetrying] = useState(false);
	const copy = orchestratorButtonCopy(row, busy);
	const control = { label: copy.label, face: copy.running ? "open" : "play", busy, disabled: busy, press: () => onPress(row), issue } as const;
	if (row.action === "open" || busy) return control;
	if (issue?.kind === "offline") return { ...control, disabled: true };
	if (issue?.kind !== "unreachable" || !onRetry) return control;
	const retry = async () => {
		haptics.tap();
		setRetrying(true);
		try {
			await onRetry(row);
		} catch {
			// The line goes back to saying the machine can't be reached.
		} finally {
			setRetrying(false);
		}
	};
	return {
		label: `Retry ${issue.machine}`,
		face: "retry",
		busy: retrying,
		disabled: retrying,
		press: () => void retry(),
		issue: retrying ? { ...issue, kind: "reconnecting" } : issue,
	};
}

/** The orchestrator's state and a detail, or what stops its machine in their place. */
function OrchestratorStateLine({ status, detail, issue, issueLine }: {
	status: { label: string; color: string; breathing: boolean };
	detail: string;
	issue?: MachineIssue;
	issueLine?: string | null;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	if (issueLine && issue?.kind === "reconnecting") return <ShimmerText text={issueLine} style={styles.summary} color={t.textTertiary} highlight={t.textPrimary} active />;
	if (issueLine) return <Text style={styles.summary} numberOfLines={1}>{issueLine}</Text>;
	// Nothing confirms the state while the machine reconnects, so its mark rests.
	const color = issue ? t.textTertiary : status.color;
	return (
		<>
			<Dot color={color} size={6} breathing={status.breathing && !issue} />
			<Text style={[styles.summaryStrong, styles.statusLabel, { color }]} numberOfLines={1}>
				{status.label}
			</Text>
			<Text style={styles.summary} numberOfLines={1}>
				{` · ${detail}`}
			</Text>
		</>
	);
}

/**
 * The orchestrator's round button at a row's end: a play button to start or
 * resume it, and the orchestrator's own mark once it runs and opens. Not a
 * chevron: at a row's end a chevron reads as "open this row", and the row
 * opens the project.
 */
function OrchestratorPill({ name, control }: { name: string; control: OrchestratorControl }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { label, face, busy, disabled, press } = control;
	// One quiet fill for every face: a solid accent disc outweighed the name.
	const ink = t.textPrimary;
	const feedback = usePressFeedback("button", { tone: "neutral" });
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`${label}, ${name}`}
			accessibilityState={{ busy, disabled }}
			disabled={disabled}
			hitSlop={PILL_HIT_SLOP}
			android_ripple={feedback.android_ripple}
			onPress={press}
			style={({ pressed }) => [styles.pill, disabled && !busy && styles.pillOff, pressed && feedback.pressed]}
		>
			{busy ? <Spinner size={iconSize.sm} color={ink} />
				: face === "retry" ? <AppSymbol name="refresh" size={iconSize.md} color={ink} />
				: <OrchestratorGlyph live={face === "open"} color={ink} />}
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
	issue,
	onPress,
	onRetry,
	shared,
}: {
	row: OrchestratorProjectRow;
	stats: ProjectPageStats;
	busy: boolean;
	/** What stops the project's machine. */
	issue?: MachineIssue;
	onPress: (row: OrchestratorProjectRow) => void;
	/** Reaches for the project's machine again. */
	onRetry?: (row: OrchestratorProjectRow) => Promise<unknown>;
	/**
	 * A project shared with this person: who shared it, said over the stats as
	 * the desktop's people mark says it. A guest opens a running orchestrator
	 * but never starts one, so its card shows only while one runs.
	 */
	shared?: { lines: string[] };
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
	const orchestratorShown = !shared || row.action === "open";
	const control = useOrchestratorControl(row, busy, issue, onPress, onRetry);
	const issueLine = control.issue && orchestratorIssueLine(row, control.issue, status.label);
	return (
		<View>
			{shared ? (
				<View testID="shared-project-header" style={styles.sharedHeader} accessible accessibilityLabel={shared.lines.join(". ")}>
					<AppSymbol name="shared" size={14} color={t.textTertiary} />
					<Text style={styles.sharedHeaderText} numberOfLines={2}>{shared.lines.join(" · ")}</Text>
				</View>
			) : null}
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
			{orchestratorShown ? <TrailingActionRow
				style={styles.orchestratorCard}
				bodyStyle={styles.orchestratorBody}
				accessibilityLabel={`${control.label}, ${issueLine || status.label}, ${row.detail}`}
				disabled={control.disabled}
				onPress={control.press}
				trailing={<OrchestratorPill name={row.project.name} control={control} />}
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
					<OrchestratorStateLine status={status} detail={row.detail} issue={control.issue} issueLine={issueLine} />
				</View>
			</TrailingActionRow> : null}
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		// A flat row like a worker row: no card, just the inset divider.
		row: { backgroundColor: t.bgBase },
		body: { paddingLeft: space.lg, paddingVertical: space.md, gap: space.hair },
		bodyAboveFooter: { paddingBottom: space.hair },
		slotAboveFooter: { paddingTop: space.md - space.hair },
		footer: { paddingHorizontal: space.lg, paddingBottom: space.md },
		trailingRow: { flexDirection: "row", alignItems: "stretch" },
		trailingBody: { flex: 1, minWidth: 0, justifyContent: "center" },
		// With no control at the end, the body keeps the inset the slot would give it.
		bodyAlone: { paddingRight: space.lg },
		// Centred on the row whatever its height, and never narrower than its pill.
		trailingSlot: { flexShrink: 0, justifyContent: "center", paddingLeft: space.md, paddingRight: space.lg },
		divider: { marginLeft: space.lg, height: rowDividerWidth, backgroundColor: t.borderSubtle },

		project: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: 16, lineHeight: 21, fontWeight: "600", letterSpacing: -0.15 },
		nameRow: { flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 },
		sharedHeader: { flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.lg, paddingTop: space.sm },
		sharedHeaderText: { fontFamily: "DMSans_400Regular", flexShrink: 1, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		nameText: { flexShrink: 1 },
		// Where the machine sits on an own project's row.
		sharedBy: { marginLeft: "auto", paddingLeft: space.sm, maxWidth: "55%", textAlign: "right" },
		// Pushed to the line's end, as on a worker row, and the first thing to
		// give way when the line runs out.
		machineIdentity: { marginLeft: "auto", paddingLeft: space.sm, maxWidth: "50%", flexShrink: 1 },
		projectMachineIdentity: { maxWidth: 132, flexShrink: 1 },

		summaryRow: { flexDirection: "row", alignItems: "center", minWidth: 0 },
		// The machine's glyph sets the line's height, and the line keeps it when its words take the glyph's place.
		summaryRowWithMachine: { minHeight: 22 },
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

		pillOff: { opacity: stateOpacity.disabled },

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

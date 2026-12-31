import { memo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { checkKeys, prReviewers, type PRReviewer } from "../../shared/pr/pr-readiness";
import type { PRCheck, SessionPRSummary } from "./api";
import { AppSymbol } from "./AppSymbol";
import { Feather, type FeatherIconName } from "./icons";
import { LineCounts } from "./LineCounts";
import { Spinner } from "./Spinner";
import { rowDividerWidth } from "./divider";
import { openGitHub } from "./openGitHub";
import type { MergeTone } from "./prMerge";
import { PRDescription, useDescription } from "./PRDescription";
import { prChecksView, prDetailsMessage, type PRDetailsState } from "./prPageView";
import { usePressFeedback } from "./pressFeedback";
import { ReviewActionButton } from "./review-action-button";
import { symbols, type AppSymbolName } from "./symbols";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { font, fontScaleCap, gutter, iconSize, radius, space, touchTarget, type } from "./tokens";
import { Dot, ListSectionHeader } from "./ui";

/**
 * The PR page's Overview: where the merge stands, its checks and reviewers,
 * the files it changes and its description. Desktop's PR tab side column and
 * Summary tab, stacked for a phone.
 */
export const PROverview = memo(function PROverview({ pr, details, mergeLine, onOpenFiles, onRetryDetails }: {
	pr: SessionPRSummary;
	details: PRDetailsState;
	/** Undefined when desktop hides it: merged, closed, draft, or not known yet. */
	mergeLine?: { label: string; tone: MergeTone };
	/** Opens the Files screen pinned to the PR; undefined where it can't be read (Cloud). */
	onOpenFiles?: () => void;
	/** Reads the details again, offered when they couldn't be. */
	onRetryDetails?: () => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const loaded = details === "loaded";
	const reviewers = prReviewers({ ...pr, author: pr.author ?? "" });
	// Hidden markers alone (an untouched template) leave nothing to draw.
	const description = useDescription(pr.description, pr.descriptionTruncated);
	return (
		<View>
			<ListSectionHeader label="Status" />
			{mergeLine ? (
				<View style={styles.row} accessible accessibilityLabel={`Merge status: ${mergeLine.label}`}>
					<Dot color={toneColor(t, mergeLine.tone)} size={8} />
					<Text maxFontSizeMultiplier={fontScaleCap.body} style={[styles.mergeLabel, { color: toneColor(t, mergeLine.tone) }]}>{mergeLine.label}</Text>
				</View>
			) : null}
			<ChecksBlock pr={pr} loaded={loaded} />
			{details === "unavailable" && onRetryDetails ? (
				<View accessibilityRole="alert" style={styles.retry}>
					<Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.retryText} testID="pr-details-state">{prDetailsMessage.unavailable}</Text>
					<ReviewActionButton label="Retry" accessibilityLabel="Retry loading details" icon={symbols.refresh} tone="outlined" onPress={onRetryDetails} />
				</View>
			) : !loaded ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.note} testID="pr-details-state">{prDetailsMessage[details]}</Text> : null}

			{loaded || reviewers.length ? <>
				<ListSectionHeader label="Reviewers" count={reviewers.length || undefined} />
				{reviewers.length
					? reviewers.map((reviewer) => <ReviewerRow key={reviewer.login} reviewer={reviewer} />)
					: <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.note}>No reviewers</Text>}
			</> : null}

			{onOpenFiles ? <>
				<ListSectionHeader label="Changes" />
				<FilesRow pr={pr} onPress={onOpenFiles} />
			</> : null}

			{/* One cut short keeps its link even when the cut left only a hidden marker. */}
			{description || pr.descriptionTruncated ? <>
				<ListSectionHeader label="Description" />
				<View style={styles.description}>
					{description ? <PRDescription segments={description} prUrl={pr.htmlUrl || pr.url} /> : null}
					{pr.descriptionTruncated ? <LinkRow label="Open on GitHub" icon="openExternal" onPress={() => void openGitHub(pr.htmlUrl || pr.url)} /> : null}
				</View>
			</> : null}
		</View>
	);
});

/** The checks: a bar of how many passed when every check is known, and the ones failing by name. */
function ChecksBlock({ pr, loaded }: { pr: SessionPRSummary; loaded: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const view = prChecksView(pr);
	const keys = checkKeys(view.named);
	const none = loaded && !view.bar && !view.named.length && !view.failingOnly && pr.ci.state === "unknown";
	if (!view.bar && !view.named.length && !view.failingOnly && !none) return null;
	return (
		<View>
			{view.bar ? (
				<View style={styles.checksHead} accessible accessibilityLabel={`Checks: ${view.note}${view.bar.failed ? `, ${view.bar.failed} failing` : ""}${view.bar.running ? `, ${view.bar.running} running` : ""}`}>
					<View style={styles.checksTitleLine}>
						<Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.rowLabel}>Checks</Text>
						<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.rowValue}>{view.note}</Text>
					</View>
					<View style={styles.bar}>
						{view.bar.passed ? <View style={[styles.segment, { flex: view.bar.passed, backgroundColor: t.green }]} /> : null}
						{view.bar.failed ? <View style={[styles.segment, { flex: view.bar.failed, backgroundColor: t.red }]} /> : null}
						{view.bar.running ? <View style={[styles.segment, { flex: view.bar.running, backgroundColor: t.blue }]} /> : null}
						{view.bar.other ? <View style={[styles.segment, { flex: view.bar.other, backgroundColor: t.borderDefault }]} /> : null}
					</View>
				</View>
			) : none ? (
				<View style={styles.row}><Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.quiet}>No checks reported</Text></View>
			) : null}
			{view.named.map((check, index) => <CheckRow key={keys[index]} check={check} />)}
			{view.more ? <LinkRow label={`+${view.more.count} more`} onPress={view.more.url ? () => void openGitHub(view.more!.url!) : undefined} /> : null}
			{view.failingOnly ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.note}>Only failing checks are listed for this PR.</Text> : null}
		</View>
	);
}

const checkGlyph: Record<Exclude<PRCheck["status"], "in_progress">, { name: FeatherIconName; tone: "red" | "muted" | "green" }> = {
	failed: { name: "x-circle", tone: "red" },
	cancelled: { name: "circle-slash", tone: "muted" },
	queued: { name: "clock", tone: "muted" },
	unknown: { name: "circle", tone: "muted" },
	passed: { name: "check-circle", tone: "green" },
	skipped: { name: "circle-slash", tone: "muted" },
};

function CheckRow({ check }: { check: PRCheck }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const glyph = check.status === "in_progress" ? undefined : checkGlyph[check.status];
	const status = check.status === "cancelled" ? "cancelled" : check.status === "failed" ? "failed" : check.status.replace("_", " ");
	const url = check.url;
	return (
		<Pressable
			accessibilityRole={url ? "link" : undefined}
			accessibilityLabel={`${check.name}, ${status}`}
			disabled={!url}
			onPress={url ? () => void openGitHub(url) : undefined}
			android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.row, pressed && feedback.pressed]}
		>
			{glyph ? <Feather name={glyph.name} size={iconSize.sm} color={glyph.tone === "red" ? t.red : glyph.tone === "green" ? t.green : t.textTertiary} /> : <Spinner size={iconSize.sm} color={t.blue} />}
			<Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.checkName} numberOfLines={1}>{check.name}</Text>
			{url ? <AppSymbol name="chevronForward" size={iconSize.xs} color={t.textTertiary} /> : null}
		</Pressable>
	);
}

const reviewerGlyph: Record<PRReviewer["status"], { name: FeatherIconName; label: string; tone: "green" | "orange" | "muted" }> = {
	approved: { name: "check-circle", label: "Approved", tone: "green" },
	changes_requested: { name: "file-diff", label: "Changes requested", tone: "orange" },
	commented: { name: "circle", label: "Commented", tone: "muted" },
	pending: { name: "clock", label: "Review pending", tone: "orange" },
};

function ReviewerRow({ reviewer }: { reviewer: PRReviewer }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const glyph = reviewerGlyph[reviewer.status];
	const color = glyph.tone === "green" ? t.green : glyph.tone === "orange" ? t.orange : t.textTertiary;
	return (
		<View style={styles.row} accessible accessibilityLabel={`${reviewer.login}, ${glyph.label}`}>
			<Feather name={glyph.name} size={iconSize.sm} color={color} />
			<Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.reviewer} numberOfLines={1}>{reviewer.login}{reviewer.bot ? <Text style={styles.quiet}> bot</Text> : null}</Text>
			<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.rowValue, reviewer.status !== "commented" && { color }]}>{glyph.label}</Text>
		</View>
	);
}

function FilesRow({ pr, onPress }: { pr: SessionPRSummary; onPress: () => void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const files = `${pr.changedFiles} ${pr.changedFiles === 1 ? "file" : "files"}`;
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`Files changed: ${files}, ${pr.additions} added, ${pr.deletions} removed`}
			onPress={onPress}
			android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.row, pressed && feedback.pressed]}
		>
			<AppSymbol name="fileText" size={iconSize.sm} color={t.textSecondary} />
			<Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.rowLabel}>Files changed</Text>
			<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.rowValue}>
				<LineCounts additions={pr.additions} deletions={pr.deletions} />{`  ${pr.changedFiles.toLocaleString()}`}
			</Text>
			<AppSymbol name="chevronForward" size={iconSize.xs} color={t.textTertiary} />
		</Pressable>
	);
}

function LinkRow({ label, icon, onPress }: { label: string; icon?: AppSymbolName; onPress?: () => void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	return (
		<Pressable accessibilityRole="link" disabled={!onPress} onPress={onPress} android_ripple={feedback.android_ripple} style={({ pressed }) => [styles.link, pressed && feedback.pressed]}>
			<Text maxFontSizeMultiplier={fontScaleCap.body} style={[styles.linkLabel, { color: t.accent }]}>{label}</Text>
			{icon ? <AppSymbol name={icon} size={iconSize.xs} color={t.accent} /> : null}
		</Pressable>
	);
}

function toneColor(t: Theme, tone: MergeTone): string {
	switch (tone) {
		case "green": return t.green;
		case "purple": return t.purple;
		case "amber": return t.amber;
		case "orange": return t.orange;
		case "red": return t.red;
		default: return t.textSecondary;
	}
}

const makeStyles = (t: Theme) => StyleSheet.create({
	row: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: gutter, paddingVertical: space.sm, borderBottomWidth: rowDividerWidth, borderBottomColor: t.borderSubtle, backgroundColor: t.bgBase },
	mergeLabel: { ...type.callout, flex: 1, fontFamily: font.semibold, fontWeight: "600" },
	checksHead: { paddingHorizontal: gutter, paddingVertical: space.md, gap: space.sm, borderBottomWidth: rowDividerWidth, borderBottomColor: t.borderSubtle },
	checksTitleLine: { flexDirection: "row", alignItems: "center", gap: space.sm },
	bar: { flexDirection: "row", height: 6, gap: 2, borderRadius: radius.pill, overflow: "hidden", backgroundColor: t.bgSubtle },
	segment: { height: 6 },
	rowLabel: { ...type.callout, flex: 1, color: t.textPrimary },
	rowValue: { ...type.footnote, color: t.textTertiary },
	checkName: { ...type.callout, flex: 1, color: t.textPrimary },
	reviewer: { ...type.callout, flex: 1, color: t.textPrimary },
	quiet: { color: t.textTertiary },
	note: { ...type.footnote, color: t.textTertiary, paddingHorizontal: gutter, paddingVertical: space.sm },
	retry: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: gutter, paddingVertical: space.xs },
	retryText: { ...type.footnote, flex: 1, color: t.textTertiary },
	description: { paddingHorizontal: gutter, paddingTop: space.sm, paddingBottom: space.md },
	link: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.xxs, paddingHorizontal: gutter },
	linkLabel: { ...type.callout, fontFamily: font.medium, fontWeight: "500" },
});

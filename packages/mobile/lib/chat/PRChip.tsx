import { Feather } from "../icons";
import { StyleSheet, Text } from "react-native";
import type { DashboardPR, SessionPRSummary } from "../api";
import { AppSymbol } from "../AppSymbol";
import { resolveChromeIcon, type ChromeIcon } from "../chromeIcon";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { prResolvedLifecycle, prReviewPromptHeadline, toneColor, type PRQuickStatus, type PRStatusKey, type Tone } from "../prView";
import { PR_GLYPHS, PR_TONES, pullRequestMoreWords, type WorkerRowPullRequest } from "../workerRowPullRequest";
import { font, fontScaleCap, iconSize, space, type } from "../tokens";

/** Waiting on CI or a reviewer. */
const pending = { ios: "clock", android: "schedule" } as const;

/**
 * The chip's status: what to do next, or "Merging…" while a merge the phone
 * started from the PR page runs (see prMergeTracker).
 */
export function prChipHeadline(pr: DashboardPR, summary?: SessionPRSummary, merging = false): PRQuickStatus {
	return merging ? { key: "merged", text: "Merging…", tone: "merged" } : prReviewPromptHeadline(pr, summary);
}

/** What the composer's PR chip says to a screen reader, the session's other PRs included. */
export function prChipAccessibilityLabel(pr: DashboardPR, summary?: SessionPRSummary, badge?: WorkerRowPullRequest, merging = false): string {
	return `Pull request ${pr.number}, ${prChipHeadline(pr, summary, merging).text}${badge ? pullRequestMoreWords(badge) : ""}`;
}

/**
 * The session's pull request inside one of the composer's chips: its state's
 * icon, its number and
 * the one status that decides what to do next, in that status's colour. The
 * chip opens the review, where the rest of the PR's state lives.
 */
export function PRChipContent({ pr, summary, more, merging = false }: {
	pr: DashboardPR;
	summary?: SessionPRSummary;
	/** The session's other PRs: a `+N` in their tone (see workerRowPullRequest's moreTone). */
	more?: { count: number; tone: Tone | null };
	/** A merge of `pr` started from its page is still running. */
	merging?: boolean;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const headline = prChipHeadline(pr, summary, merging);
	const color = toneColor(t, headline.tone);
	const lifecycle = merging ? "merged" : prResolvedLifecycle(pr, summary);
	// Merged, closed, draft and open are the leading glyph's own words.
	const showsOwnGlyph = headline.key !== lifecycle;
	return <>
		<Feather name={PR_GLYPHS[lifecycle]} size={iconSize.xs} color={toneColor(t, PR_TONES[lifecycle])} />
		<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.number}>#{pr.number}</Text>
		{showsOwnGlyph ? <StatusGlyph icon={STATUS_ICONS[headline.key]} color={color} /> : null}
		<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.status, { color }]}>{headline.text}</Text>
		{more && more.count > 0 ? <Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.more, { color: more.tone ? toneColor(t, more.tone) : t.textSecondary }]}>{` +${more.count}`}</Text> : null}
	</>;
}

/** A status's system symbol, or the Lucide drawing for the pull-request glyphs no system set has. */
function StatusGlyph({ icon, color }: { icon: ChromeIcon; color: string }) {
	const glyph = resolveChromeIcon(icon);
	if (glyph.symbol) return <AppSymbol name={glyph.symbol} size={iconSize.xs} color={color} />;
	return <Feather name={glyph.lucide} size={iconSize.xs} color={color} />;
}

const STATUS_ICONS: Record<PRStatusKey, ChromeIcon> = {
	merged: "git-merge",
	closed: "git-pull-request-closed",
	draft: "git-pull-request-draft",
	conflict: "error",
	cancelled: "minus-circle",
	failing: "error",
	changes: "error",
	threads: "error",
	running: pending,
	ready: "checkCircle",
	passing: "checkCircle",
	review: pending,
	queued: pending,
	open: "git-pull-request",
};

const makeStyles = (t: Theme) => StyleSheet.create({
	number: { fontFamily: font.semibold, color: t.textPrimary, fontSize: type.footnote.fontSize, fontWeight: "600", marginRight: space.xxs },
	status: { fontFamily: font.medium, flexShrink: 1, fontSize: type.footnote.fontSize, fontWeight: "500" },
	// Never shrinks: the count is the one thing the chip adds for several PRs.
	more: { fontFamily: font.semibold, flexShrink: 0, fontSize: type.footnote.fontSize, fontWeight: "600" },
});

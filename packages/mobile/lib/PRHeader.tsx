import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";
import { memo } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { PRStateAction, SessionPRSummary } from "./api";
import { AppSymbol } from "./AppSymbol";
import { Feather } from "./icons";
import { LineCounts } from "./LineCounts";
import { prHeaderMeta, prStateActionLabel, prStateActions, prStateLabel } from "./prPageView";
import { stateVisualOf } from "./prView";
import { PR_GLYPHS } from "./workerRowPullRequest";
import { Spinner } from "./Spinner";
import type { Theme } from "./theme";
import { useTheme, useThemeState, useThemedStyles } from "./ThemeProvider";
import { font, fontScaleCap, gutter, iconSize, radius, space, type } from "./tokens";

/**
 * The top of the PR page, as desktop's PR tab heads it: the state as a pill
 * that changes it, the repository and number, the title, the branches it
 * merges, and who opened it how long ago.
 */
export const PRHeader = memo(function PRHeader({ pr, now, canChangeState, changing, onStateAction }: {
	pr: SessionPRSummary;
	now: number;
	/** A machine's owner can change the state; Cloud and guests leave it to GitHub. */
	canChangeState: boolean;
	/** The state change in flight, if any: the pill waits for it. */
	changing?: PRStateAction;
	onStateAction: (action: PRStateAction) => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const meta = prHeaderMeta(pr, now);
	return (
		<View style={styles.header}>
			<View style={styles.topLine}>
				<StatePill pr={pr} canChange={canChangeState} changing={changing} onAction={onStateAction} />
				<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.repo} numberOfLines={1}>
					{pr.repo ? `${pr.repo} ` : ""}<Text style={styles.number}>#{pr.number}</Text>
				</Text>
			</View>
			<Text maxFontSizeMultiplier={fontScaleCap.title} selectable accessibilityRole="header" style={styles.title}>{pr.title}</Text>
			{pr.sourceBranch && pr.targetBranch ? (
				<View style={styles.branches} accessible accessibilityLabel={`${pr.sourceBranch} into ${pr.targetBranch}`}>
					<Text maxFontSizeMultiplier={fontScaleCap.chrome} numberOfLines={1} ellipsizeMode="middle" style={[styles.branch, styles.head]}>{pr.sourceBranch}</Text>
					<AppSymbol name="chevronForward" size={iconSize.xs} color={t.textTertiary} />
					<Text maxFontSizeMultiplier={fontScaleCap.chrome} numberOfLines={1} style={styles.branch}>{pr.targetBranch}</Text>
				</View>
			) : null}
			{meta.length ? (
				<View style={styles.metaLine}>
					<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.meta} numberOfLines={1}>{meta.join(" · ")}</Text>
					{pr.additions || pr.deletions ? (
						<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.meta} accessibilityLabel={`${pr.additions} added, ${pr.deletions} removed`}>
							{" · "}<LineCounts additions={pr.additions} deletions={pr.deletions} />
						</Text>
					) : null}
				</View>
			) : null}
		</View>
	);
});

/** The PR's state, tinted like the PR list's; a tap opens what it can change to. */
function StatePill({ pr, canChange, changing, onAction }: { pr: SessionPRSummary; canChange: boolean; changing?: PRStateAction; onAction: (action: PRStateAction) => void }) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const visual = stateVisualOf(t, pr.state);
	const label = prStateLabel[pr.state];
	const actions = canChange ? prStateActions(pr.state) : [];
	const pill = (
		<View
			style={[styles.pill, { backgroundColor: visual.tint }]}
			accessible
			accessibilityRole={actions.length ? "button" : "text"}
			accessibilityLabel={actions.length ? `Change the state of PR #${pr.number}, now ${label}` : label}
			accessibilityState={changing ? { busy: true } : undefined}
		>
			{changing ? <Spinner size={iconSize.xs} color={visual.color} /> : <Feather name={PR_GLYPHS[pr.state]} size={iconSize.xs} color={visual.color} />}
			<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.pillLabel, { color: visual.color }]}>{label}</Text>
			{actions.length ? <AppSymbol name="chevronDown" size={iconSize.xs} color={visual.color} /> : null}
		</View>
	);
	if (!actions.length || changing) return pill;
	const menuActions: MenuAction[] = actions.map((action) => ({
		id: action,
		title: prStateActionLabel[action],
		attributes: action === "close" ? { destructive: true } : undefined,
	}));
	return (
		<MenuView
			colorScheme={scheme}
			title={`PR #${pr.number}`}
			actions={menuActions}
			onPressAction={(event: NativeActionEvent) => onAction(event.nativeEvent.event as PRStateAction)}
			testID="pr-state-menu"
		>
			{pill}
		</MenuView>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	header: { paddingHorizontal: gutter, paddingTop: space.md, paddingBottom: space.lg, gap: space.sm },
	topLine: { flexDirection: "row", alignItems: "center", gap: space.sm },
	pill: { flexDirection: "row", alignItems: "center", gap: space.xxs, minHeight: 26, paddingHorizontal: space.sm, borderRadius: radius.pill, borderCurve: "continuous" },
	pillLabel: { ...type.caption1, fontFamily: font.semibold, fontWeight: "600" },
	repo: { ...type.footnote, flex: 1, color: t.textSecondary },
	number: { fontFamily: font.medium, fontWeight: "500", color: t.textTertiary },
	title: { ...type.title3, color: t.textPrimary },
	branches: { flexDirection: "row", alignItems: "center", gap: space.xxs, minWidth: 0 },
	branch: { fontFamily: t.fontMono, fontSize: type.caption1.fontSize, lineHeight: type.caption1.lineHeight, color: t.textSecondary, backgroundColor: t.bgSubtle, paddingHorizontal: space.xs, paddingVertical: space.hair, borderRadius: radius.xs, overflow: "hidden" },
	head: { flexShrink: 1 },
	metaLine: { flexDirection: "row", alignItems: "center", minWidth: 0 },
	meta: { ...type.footnote, flexShrink: 1, color: t.textTertiary },
});

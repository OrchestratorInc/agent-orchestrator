import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";
import { useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { PRBlockReason } from "../../shared/pr/pr-readiness";
import type { PRMergeMethod } from "./api";
import { AppSymbol } from "./AppSymbol";
import { rowDividerWidth } from "./divider";
import { machineBlocks, machineIssueTitle, type MachineIssue } from "./machineFreshness";
import { mergeMethodLabel } from "./prMergeMethod";
import type { MergeReadiness, MergeTone } from "./prMerge";
import type { PRNextStep } from "./prNextStep";
import { ReviewActionButton } from "./review-action-button";
import { SwipeToMerge } from "./SwipeToMerge";
import { symbols, type AppSymbolName } from "./symbols";
import type { Theme } from "./theme";
import { useTheme, useThemeState, useThemedStyles } from "./ThemeProvider";
import { fontScaleCap, gutter, iconSize, radius, space, touchTarget, type } from "./tokens";
import { Button } from "./ui";

const METHODS: readonly PRMergeMethod[] = ["squash", "merge", "rebase"];

/** What the swipe says it will do. */
export function swipeLabel(method: PRMergeMethod, queue: boolean): string {
	if (queue) return "Swipe to add to merge queue";
	return method === "squash" ? "Swipe to squash and merge" : method === "rebase" ? "Swipe to rebase and merge" : "Swipe to merge";
}

/**
 * The bar docked at the bottom of the PR page, within thumb reach: the PR's
 * one next step, as desktop's PR action button (PRActions.tsx). A PR that can
 * merge gets the swipe, with its merge method above it; one that can't says
 * what stops it in the swipe's place; a draft or closed PR gets the button
 * that moves it on; a queued one its place and a way out.
 */
export function PRNextStepDock({ step, readiness, number, bottomInset, method, onMethod, merging, merged, busy, disabled, issue, error, onMerge, onAccessibilityMerge, onStateAction, onDequeue, onRetry }: {
	step: Exclude<PRNextStep, { kind: "reply" } | { kind: "request" } | { kind: "none" }>;
	readiness: MergeReadiness;
	number: number;
	bottomInset: number;
	method: PRMergeMethod;
	onMethod: (method: PRMergeMethod) => void;
	merging: boolean;
	merged: boolean;
	/** A state change or queue removal is in flight. */
	busy?: "state" | "dequeue";
	disabled: boolean;
	/** What stops the machine that would run the step. */
	issue?: MachineIssue | null;
	/** Why the last merge failed, said beside the swipe that failed. */
	error?: string;
	onMerge: () => Promise<boolean>;
	onAccessibilityMerge: () => void;
	onStateAction: (action: "ready" | "reopen") => void;
	onDequeue: () => void;
	/** Reaches for the machine again. */
	onRetry?: () => Promise<unknown>;
}) {
	const styles = useThemedStyles(makeStyles);
	const t = useTheme();
	const [retrying, setRetrying] = useState(false);
	const retry = async () => {
		setRetrying(true);
		try {
			await onRetry?.();
		} catch {
			// The bar still says the machine can't be reached.
		} finally {
			setRetrying(false);
		}
	};
	let body: ReactNode;
	// What the PR waits on still reads as last heard; a step the machine would run can't be taken.
	if (issue && machineBlocks(issue) && step.kind !== "blocked" && !merged && !merging) {
		const title = machineIssueTitle(issue);
		const [label, reason] = step.kind !== "merge" ? [title] : issue.kind === "offline" ? ["Offline · can't merge"] : ["Can't merge", title];
		body = <StatusBar glyph="offline" tone="muted" label={label} reason={reason} accessibilityLabel={`PR #${number}: ${label}.`} trailing={issue.kind === "unreachable" && onRetry
			? <ReviewActionButton label="Retry" accessibilityLabel={`Retry ${issue.machine}`} icon={symbols.refresh} tone="outlined" busy={retrying} disabled={retrying} onPress={() => void retry()} />
			: null} />;
	} else switch (step.kind) {
		// One swipe from the drag to merged: drawn in two places it would start
		// over as the merge lands, and skip its fade to the merged purple.
		case "merge":
		case "merged": {
			const queue = step.kind === "merge" && step.queue;
			body = <>
				{step.kind === "merge" && step.methodChoice ? <MethodPicker method={method} onMethod={onMethod} disabled={disabled || merging} /> : null}
				<SwipeToMerge label={swipeLabel(method, queue)} busyLabel={queue ? "Adding to queue…" : "Merging…"} merged={merged} mergedLabel={`Merged PR #${number}`} busy={merging} disabled={disabled} onMerge={onMerge} onAccessibilityActivate={onAccessibilityMerge} />
			</>;
			break;
		}
		case "blocked":
			body = <StatusBar glyph={blockGlyph(readiness.blockReason)} tone={readiness.tone} label={step.label} reason={step.reason} accessibilityLabel={`Can't merge PR #${number} yet: ${step.label}.`} />;
			break;
		case "queued":
			body = <StatusBar glyph="timer" tone="muted" label={step.label} reason={readiness.reason} accessibilityLabel={`PR #${number}: ${step.label}.`} trailing={step.canRemove
				? <ReviewActionButton label="Remove" accessibilityLabel="Remove from queue" icon={symbols.close} tone="outlined" busy={busy === "dequeue"} disabled={disabled || Boolean(busy)} onPress={onDequeue} />
				: null} />;
			break;
		case "state":
			body = <Button
				title={step.action === "ready" ? "Ready for review" : "Reopen pull request"}
				icon={step.action === "ready" ? "checkCircle" : "refresh"}
				loading={busy === "state"}
				disabled={disabled || Boolean(busy)}
				onPress={() => onStateAction(step.action)}
			/>;
			break;
	}
	return <View style={[styles.dock, { paddingBottom: Math.max(bottomInset, space.md), borderTopColor: t.borderDefault }]}>
		{error ? <Text accessibilityRole="alert" maxFontSizeMultiplier={fontScaleCap.body} style={[styles.error, { color: t.red }]} testID="pr-dock-error">{error}</Text> : null}
		{body}
	</View>;
}

/** The merge method, remembered per repository, as a small pull-down over the swipe. */
function MethodPicker({ method, onMethod, disabled }: { method: PRMergeMethod; onMethod: (method: PRMergeMethod) => void; disabled: boolean }) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const actions: MenuAction[] = METHODS.map((id) => ({ id, title: mergeMethodLabel[id], state: id === method ? "on" : "off" }));
	const trigger = (
		<View style={styles.method} accessible accessibilityRole="button" accessibilityLabel={`Merge method: ${mergeMethodLabel[method]}`} accessibilityState={{ disabled }}>
			<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.methodLabel}>{mergeMethodLabel[method]}</Text>
			<AppSymbol name="chevronUpDown" size={iconSize.xs} color={t.textSecondary} />
		</View>
	);
	if (disabled) return <View style={styles.methodSlot}>{trigger}</View>;
	return (
		<View style={styles.methodSlot}>
			<MenuView colorScheme={scheme} title="Merge method" actions={actions} onPressAction={(event: NativeActionEvent) => onMethod(event.nativeEvent.event as PRMergeMethod)} testID="pr-merge-method">
				{trigger}
			</MenuView>
		</View>
	);
}

/** In the swipe's place when there is nothing to swipe: what the PR is waiting on, and why. */
function StatusBar({ glyph, tone, label, reason, accessibilityLabel, trailing }: { glyph: AppSymbolName; tone: MergeTone; label: string; reason?: string; accessibilityLabel: string; trailing?: ReactNode }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const color = toneColor(t, tone);
	return (
		<View style={styles.status}>
			<View style={styles.statusMain} accessible accessibilityLabel={reason ? `${accessibilityLabel} ${reason}` : accessibilityLabel}>
				<View style={[styles.statusGlyph, { backgroundColor: toneTint(t, tone) }]}>
					<AppSymbol name={glyph} size={iconSize.md} color={color} />
				</View>
				<View style={styles.statusText}>
					<Text maxFontSizeMultiplier={fontScaleCap.body} style={[styles.statusLabel, { color }]} numberOfLines={1}>{label}</Text>
					{reason ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.statusReason} numberOfLines={2}>{reason}</Text> : null}
				</View>
			</View>
			{trailing}
		</View>
	);
}

function blockGlyph(reason: PRBlockReason | undefined): AppSymbolName {
	switch (reason) {
		case "checks":
		case "cancelled": return "error";
		case "conflict": return "warning";
		case "checking": return "timer";
		case "changes": return "fileText";
		case "review": return "history";
		case "threads": return "chat";
		default: return "info";
	}
}

function toneColor(t: Theme, tone: MergeTone): string {
	switch (tone) {
		case "green": return t.green;
		case "purple": return t.purple;
		case "amber": return t.amber;
		case "red": return t.red;
		default: return t.textSecondary;
	}
}

function toneTint(t: Theme, tone: MergeTone): string {
	switch (tone) {
		case "green": return t.tintGreen;
		case "purple": return t.tintPurple;
		case "amber": return t.tintAmber;
		case "red": return t.tintRed;
		default: return t.bgSubtle;
	}
}

/** The swipe's height, so the bar in its place doesn't make the page jump. */
const TRACK_HEIGHT = 56;

const makeStyles = (t: Theme) => StyleSheet.create({
	dock: { paddingHorizontal: gutter, paddingTop: space.md, gap: space.sm, backgroundColor: t.bgBase, borderTopWidth: rowDividerWidth },
	methodSlot: { flexDirection: "row" },
	method: { flexDirection: "row", alignItems: "center", gap: space.xxs, minHeight: touchTarget - space.md, paddingHorizontal: space.xs },
	methodLabel: { ...type.footnote, fontFamily: "DMSans_500Medium", fontWeight: "500", color: t.textSecondary },
	status: { minHeight: TRACK_HEIGHT, flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.xxs, paddingRight: space.sm, borderRadius: radius.pill, borderCurve: "continuous", backgroundColor: t.bgSubtle },
	statusMain: { flex: 1, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.xxs },
	statusGlyph: { width: TRACK_HEIGHT - space.xxs * 2, height: TRACK_HEIGHT - space.xxs * 2, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
	statusText: { flex: 1, minWidth: 0, gap: space.hair },
	statusLabel: { ...type.subheadline, fontFamily: "DMSans_600SemiBold", fontWeight: "600" },
	statusReason: { ...type.footnote, color: t.textTertiary },
	error: { ...type.footnote },
});

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import type { ServerConfig } from "../config";
import { rowDividerWidth } from "../divider";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import type { BackgroundTask } from "./api";
import { useNow, useSessionTasks } from "./hooks";
import { backgroundTaskNames, composerBackgroundTasks, elapsed, failedCount, isLive, runningCount, type TaskNameSuffixes } from "./model";
import { stopSessionTask } from "./store";

/** Rows shown before the open list scrolls, so the strip never pushes the composer off screen. */
const VISIBLE_ROWS = 4;

/**
 * The desktop's composer tab, above the chat composer: the shells the agent
 * left running and failures not yet looked at, each with its time and a Stop
 * square. One task is a single row; several fold under a "2 running · 1 failed"
 * line that opens the list. A row opens the task's output. Renders nothing while
 * no work shows, or while the last read failed (it may be out of date).
 */
export const ComposerBackgroundTasks = memo(function ComposerBackgroundTasks({ config, machine, sessionId, onOpenTask }: {
	config: ServerConfig | null;
	machine: string;
	sessionId: string;
	onOpenTask(task: BackgroundTask): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const rowFeedback = usePressFeedback("row");
	const iconFeedback = usePressFeedback("icon");
	const { key, state } = useSessionTasks(config, machine, sessionId, { enabled: true });
	const reading = state.stale ? undefined : state.reading;
	const tasks = useMemo(() => composerBackgroundTasks(reading, state.seenFailures), [reading, state.seenFailures]);
	// Parsed once per reading, not on every tick of the clock.
	const suffixes = useRef<TaskNameSuffixes>(new Map());
	const names = useMemo(() => backgroundTaskNames(tasks, suffixes.current), [tasks]);
	const live = tasks.filter(isLive);
	const failures = tasks.length - live.length;
	const now = useNow(tasks);
	const several = tasks.length > 1;
	const [open, setOpen] = useState(false);
	// Back to one row, there is no list to hold open: start closed next time.
	useEffect(() => {
		if (!several) setOpen(false);
	}, [several]);
	if (!tasks.length) return null;

	const name = (task: BackgroundTask) => names.get(task) ?? "";
	const row = (task: BackgroundTask, index: number) => {
		const failed = !isLive(task);
		const stopFailed = state.stopFailed === task.id;
		const time = elapsed(task, now);
		const status = failed ? "Failed" : task.state === "paused" ? "Paused" : "Running";
		return (
			<View key={`${task.id}:${task.runId ?? ""}`} style={[styles.row, index > 0 && styles.rowDivider]}>
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={`${name(task)}, ${status}${time ? `, ${time}` : ""}`}
					accessibilityHint="Shows its output"
					android_ripple={rowFeedback.android_ripple}
					onPress={() => {
						haptics.tap();
						onOpenTask(task);
					}}
					style={({ pressed }) => [styles.opener, pressed && rowFeedback.pressed]}
				>
					{several ? null : <AppSymbol name="terminal" size={iconSize.sm} color={t.textTertiary} />}
					<Text numberOfLines={1} style={styles.name}>{name(task)}</Text>
					{stopFailed ? <Text accessibilityRole="alert" style={styles.stopFailed}>Couldn't stop</Text>
						: time ? <Text style={styles.time}>{time}</Text> : null}
				</Pressable>
				{failed ? (
					// A failure's dot sits where the Stop square would, so the times line up.
					<View style={styles.trailing}>
						<View accessibilityLabel="Failed" style={styles.failedDot} />
					</View>
				) : task.stoppable ? (
					<Pressable
						accessibilityRole="button"
						accessibilityLabel={`Stop ${name(task)}`}
						accessibilityState={{ disabled: state.stopping.has(task.id), busy: state.stopping.has(task.id) }}
						disabled={state.stopping.has(task.id)}
						android_ripple={iconFeedback.android_ripple}
						onPress={() => {
							haptics.tap();
							stopSessionTask(key, task.id);
						}}
						style={({ pressed }) => [styles.trailing, pressed && iconFeedback.pressed, state.stopping.has(task.id) && styles.disabled]}
					>
						<View style={styles.stopSquare} />
					</Pressable>
				) : (
					// Background work is meant to keep running; one its agent can't stop ends flush.
					<View style={styles.flush} />
				)}
			</View>
		);
	};

	return (
		<View accessibilityLabel="Background tasks" style={styles.dock}>
			{several ? (
				<Pressable
					accessibilityRole="button"
					accessibilityState={{ expanded: open }}
					accessibilityLabel={[live.length ? runningCount(live.length) : "", failures ? failedCount(failures) : ""].filter(Boolean).join(", ") + " background tasks"}
					android_ripple={rowFeedback.android_ripple}
					onPress={() => {
						haptics.select();
						setOpen((value) => !value);
					}}
					style={({ pressed }) => [styles.header, pressed && rowFeedback.pressed]}
				>
					<AppSymbol name={open ? "chevronDown" : "chevronForward"} size={iconSize.xs} color={t.textTertiary} />
					<AppSymbol name="terminal" size={iconSize.sm} color={t.textTertiary} />
					{live.length ? <Text style={styles.headerText}>{runningCount(live.length)}</Text> : null}
					{live.length && failures ? <Text style={styles.separator}>·</Text> : null}
					{failures ? <Text numberOfLines={1} style={styles.failedText}>{failedCount(failures)}</Text> : null}
				</Pressable>
			) : null}
			{!several ? row(tasks[0], 0) : open ? (
				<ScrollView
					accessibilityRole="list"
					style={[styles.list, { maxHeight: VISIBLE_ROWS * touchTarget }]}
					scrollEnabled={tasks.length > VISIBLE_ROWS}
					keyboardShouldPersistTaps="handled"
				>
					{tasks.map((task, index) => row(task, index + 1))}
				</ScrollView>
			) : null}
		</View>
	);
});

const makeStyles = (t: Theme) => StyleSheet.create({
	// The queued messages' card: the same elevated surface, border and radius.
	dock: { overflow: "hidden", backgroundColor: t.bgElevated, borderWidth: rowDividerWidth, borderColor: t.borderDefault, borderRadius: radius.lg, borderCurve: "continuous" },
	header: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md },
	headerText: { fontFamily: "DMSans_500Medium", flexShrink: 0, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
	separator: { color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	failedText: { fontFamily: "DMSans_500Medium", flexShrink: 1, color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
	list: { flexGrow: 0 },
	row: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", paddingRight: space.xxs },
	rowDivider: { borderTopWidth: rowDividerWidth, borderTopColor: t.borderSubtle },
	opener: { flex: 1, minWidth: 0, minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md, paddingRight: space.xs },
	name: { fontFamily: "DMSans_500Medium", flex: 1, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
	time: { fontFamily: "DMSans_400Regular", flexShrink: 0, color: t.textTertiary, fontSize: type.caption1.fontSize, lineHeight: type.caption1.lineHeight, fontVariant: ["tabular-nums"] },
	stopFailed: { fontFamily: "DMSans_400Regular", flexShrink: 0, color: t.red, fontSize: type.caption1.fontSize, lineHeight: type.caption1.lineHeight },
	trailing: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	flush: { width: space.sm },
	stopSquare: { width: 10, height: 10, borderRadius: 2, backgroundColor: t.textSecondary },
	failedDot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: t.red },
	disabled: { opacity: stateOpacity.disabled },
});

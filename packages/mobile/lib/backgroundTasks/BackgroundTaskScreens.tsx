import { useIsFocused, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, SectionList, StyleSheet, Text, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { lineTone, outputLines, outputSummary } from "../../../shared/background-tasks/output-lines";
import { AppSymbol } from "../AppSymbol";
import type { ServerConfig } from "../config";
import { rowDividerWidth } from "../divider";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { gutter, iconSize, space, touchTarget, type } from "../tokens";
import { Button, EmptyState, ListSectionHeader } from "../ui";
import { useNow, useSessionTasks, useTaskOutput } from "./hooks";
import { backgroundTaskName, backgroundTaskNames, elapsed, entryStateLabel, isLive, isRunningEntry, newestTasksFirst, type TaskEntry, type TaskNameSuffixes } from "./model";
import { acknowledgeFailedTask, setOpenTask, stopSessionTask, type SessionTasks } from "./store";

type ScreenProps = { config: ServerConfig | null; machine: string; sessionId: string; hostId?: string };

/**
 * The desktop's Background tasks side-panel tab as a page: every task the chat
 * ran, running ones first, or one task's output when `taskId` names it.
 */
export function BackgroundTasksScreen({ taskId, ...props }: ScreenProps & { taskId?: string }) {
	const focused = useIsFocused();
	const { key, state } = useSessionTasks(props.config, props.machine, props.sessionId, { enabled: focused, fast: true });
	if (taskId) return <TaskOutputPage {...props} sessionKey={key} state={state} taskId={taskId} focused={focused} />;
	return <TaskListPage {...props} state={state} />;
}

function TaskListPage({ sessionId, hostId, state }: ScreenProps & { state: SessionTasks }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const navigation = useNavigation();
	useLayoutEffect(() => navigation.setOptions({ title: "Background tasks" }), [navigation]);
	const newestFirst = useMemo(() => newestTasksFirst(state.entries), [state.entries]);
	const running = newestFirst.filter(isRunningEntry);
	const finished = newestFirst.filter((entry) => !isRunningEntry(entry));
	const now = useNow(running.map((entry) => entry.task));
	// Named together, so two dev servers read "Dev server · frontend" and "Dev
	// server · backend"; a row keeps its name while it shows.
	const suffixes = useRef<TaskNameSuffixes>(new Map());
	const names = useMemo(() => backgroundTaskNames(newestFirst.map((entry) => entry.task), suffixes.current), [newestFirst]);
	const open = useCallback((entry: TaskEntry) => {
		haptics.tap();
		router.push({ pathname: "/background-tasks/[sessionId]", params: { sessionId, hostId, taskId: entry.task.id } });
	}, [hostId, router, sessionId]);

	if (!state.reading && !state.stale && !state.entries.length) return <View style={styles.center}><ActivityIndicator color={t.accent} /></View>;
	if (!state.entries.length) {
		if (state.stale) return <View style={styles.center}><EmptyState icon="offline" title="Couldn't load background tasks" message="They show up once the machine answers again." /></View>;
		if (state.reading?.availability === "unavailable") return <View style={styles.center}><EmptyState icon="terminal" title="Not reported" message="This agent doesn't report its background tasks, or isn't running right now." /></View>;
		return <View style={styles.center}><EmptyState icon="terminal" title="No background tasks" message="Shells the agent leaves running, like dev servers, tests and builds, show up here." /></View>;
	}
	const sections = [
		...(running.length ? [{ key: "running", label: state.stale ? "Running · stale" : "Running", data: running }] : []),
		...(finished.length ? [{ key: "finished", label: "Finished", data: finished }] : []),
	];
	return (
		<SectionList
			style={styles.screen}
			contentInsetAdjustmentBehavior="automatic"
			contentContainerStyle={styles.listContent}
			sections={sections}
			keyExtractor={(entry) => entry.task.id}
			stickySectionHeadersEnabled={false}
			renderSectionHeader={({ section }) => <ListSectionHeader label={section.label} count={section.data.length} bare />}
			renderItem={({ item, index }) => <TaskRow entry={item} name={names.get(item.task) ?? backgroundTaskName(item.task)} now={now} first={index === 0} onPress={() => open(item)} />}
		/>
	);
}

/** One task as a line: its mark and name, then how it stands and how long it ran. */
function TaskRow({ entry, name, now, first, onPress }: { entry: TaskEntry; name: string; now: number; first: boolean; onPress(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	// A task that ended unreported has no end time to measure to.
	const time = entry.ended ? null : elapsed(entry.task, now);
	const label = entryStateLabel(entry);
	// Running and completed need no word: the section, the dot and the time say it.
	const word = entry.ended || ["failed", "stopped", "paused"].includes(entry.task.state) ? label : null;
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`${name}, ${label}${time ? `, ${time}` : ""}`}
			accessibilityHint="Shows its output"
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [styles.taskRow, !first && styles.rowDivider, pressed && feedback.pressed]}
		>
			<TaskMark entry={entry} />
			<Text numberOfLines={1} style={styles.taskName}>{name}</Text>
			{word ? <Text style={[styles.taskState, !entry.ended && entry.task.state === "failed" && styles.failedText]}>{word}</Text> : null}
			{time ? <Text style={styles.taskTime}>{time}</Text> : null}
			<AppSymbol name="chevronForward" size={iconSize.xs} color={t.textFaint} />
		</Pressable>
	);
}

/** The terminal mark, with a dot while the task runs or after it failed. */
function TaskMark({ entry }: { entry: TaskEntry }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const failed = !entry.ended && entry.task.state === "failed";
	return (
		<View style={styles.mark}>
			<AppSymbol name="terminal" size={iconSize.sm} color={t.textTertiary} />
			{isRunningEntry(entry) || failed ? <View style={[styles.markDot, { backgroundColor: failed ? t.red : t.green }]} /> : null}
		</View>
	);
}

/**
 * One task: what it is, how it stands, the command it runs and its latest
 * output, which follows its newest line until the reader scrolls up.
 */
function TaskOutputPage({ config, sessionKey, sessionId, state, taskId, focused }: ScreenProps & { sessionKey: string; state: SessionTasks; taskId: string; focused: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const navigation = useNavigation();
	const entry = state.entries.find((candidate) => candidate.task.id === taskId);
	const name = entry ? backgroundTaskName(entry.task) : "Background task";
	useLayoutEffect(() => navigation.setOptions({ title: name }), [name, navigation]);
	// The task on screen is never pruned from the list.
	useEffect(() => {
		setOpenTask(sessionKey, taskId);
		return () => setOpenTask(sessionKey, undefined);
	}, [sessionKey, taskId]);
	// A failure shown here no longer needs the chip to count it.
	const failedRun = entry && !entry.ended && entry.task.state === "failed" ? entry.task : undefined;
	useEffect(() => {
		if (focused && failedRun) acknowledgeFailedTask(sessionKey, failedRun);
	}, [failedRun, focused, sessionKey]);

	if (!entry) {
		if (!state.reading && !state.stale) return <View style={styles.center}><ActivityIndicator color={t.accent} /></View>;
		// No reading has landed yet, so nothing says the task is gone.
		if (!state.reading) return <View style={styles.center}><EmptyState icon="offline" title="Couldn't load this task" message="It shows up once the machine answers again." /></View>;
		return <View style={styles.center}><EmptyState icon="terminal" title="Task not found" message="The chat no longer reports this task." /></View>;
	}
	// One run per mount: a rerun under the same ID starts following again, never under the last run's held text.
	return <TaskOutput key={`${entry.task.id}:${entry.task.runId ?? ""}`} config={config} sessionKey={sessionKey} sessionId={sessionId} entry={entry} state={state} focused={focused} />;
}

function TaskOutput({ config, sessionKey, sessionId, entry, state, focused }: { config: ServerConfig | null; sessionKey: string; sessionId: string; entry: TaskEntry; state: SessionTasks; focused: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { task, ended } = entry;
	const live = !ended && isLive(task);
	const now = useNow(live ? [task] : []);
	const output = useTaskOutput(config, sessionKey, sessionId, task, { enabled: focused, live: live && !state.stale, over: !live });
	const shown = output.output?.availability === "ready" ? output.output : undefined;
	const name = backgroundTaskName(task);
	// A task that ended unreported has no end time to measure to, as in the list.
	const time = ended ? null : elapsed(task, now);
	const command = task.command && task.command !== name ? task.command : null;
	const stopping = state.stopping.has(task.id);

	// Following the newest line; scrolling up holds the text being read still.
	const scroll = useRef<ScrollView>(null);
	const [following, setFollowing] = useState(true);
	const [held, setHeld] = useState<string>();
	const text = following || held === undefined ? shown?.output ?? "" : held;
	const lines = useMemo(() => outputLines(text), [text]);
	const summary = useMemo(() => (text ? outputSummary(text) : null), [text]);
	const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
		const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
		const atBottom = contentOffset.y + layoutMeasurement.height >= contentSize.height - 24;
		if (atBottom === following) return;
		if (!atBottom) setHeld(shown?.output ?? "");
		else setHeld(undefined);
		setFollowing(atBottom);
	};
	const jumpToLatest = () => {
		haptics.tap();
		setHeld(undefined);
		setFollowing(true);
		scroll.current?.scrollToEnd({ animated: true });
	};

	const note = (message: string) => <Text style={styles.note}>{message}</Text>;
	let body: ReactNode = null;
	if (output.error && !shown) body = note("Couldn't load the output");
	else if (shown) {
		body = <>
			{shown.lastRead ? note("The chat stopped reporting this task. This is the last output read.") : null}
			{output.error ? note("Couldn't load the output") : null}
			{shown.output === "" ? note(shown.logOutsideWorkspace ? "This task writes its output to a log outside the workspace, which isn't shown here." : "No output yet") : (
				<View accessibilityLabel="Output" style={styles.output}>
					{shown.truncated ? <Text style={styles.truncated}>Older output isn't shown</Text> : null}
					{lines.map((line, index) => {
						const tone = lineTone(line);
						return (
							<Text
								// Rows hold no state, so reusing one for a shifted line costs only its text.
								key={index}
								selectable
								style={[
									styles.line,
									tone === "ok" && { color: t.green },
									tone === "warning" && { color: t.amber, backgroundColor: t.tintAmber },
									tone === "error" && { color: t.red, backgroundColor: t.tintRed },
								]}
							>
								{line || " "}
							</Text>
						);
					})}
				</View>
			)}
		</>;
	} else if (output.output?.availability === "unavailable") {
		body = note(ended ? "The chat stopped reporting this task before its output was read." : "This agent doesn't report this task's output");
	} else body = <ActivityIndicator style={styles.spinner} color={t.accent} />;

	return (
		<View style={styles.screen}>
			<ScrollView
				ref={scroll}
				style={styles.screen}
				contentInsetAdjustmentBehavior="automatic"
				contentContainerStyle={styles.detailContent}
				onScroll={onScroll}
				scrollEventThrottle={64}
				onContentSizeChange={() => {
					if (following && lines.length) scroll.current?.scrollToEnd({ animated: false });
				}}
			>
				<View style={styles.header}>
					<View style={styles.headerLine}>
						<TaskMark entry={entry} />
						<Text style={styles.headerState}>
							{entryStateLabel(entry)}
							{time ? ` · ${time}` : ""}
							{state.stale ? " · stale" : ""}
						</Text>
						{state.stopFailed === task.id ? <Text accessibilityRole="alert" style={[styles.headerState, styles.failedText]}>Couldn't stop</Text> : null}
						{live && task.stoppable ? (
							<Button
								title="Stop"
								icon="stop"
								variant="secondary"
								loading={stopping}
								disabled={state.stale}
								onPress={() => stopSessionTask(sessionKey, task.id)}
								style={styles.stop}
							/>
						) : null}
					</View>
					{command ? <Text selectable style={styles.command}>{command}</Text> : null}
					{summary ? (
						<Text style={styles.summary}>
							{summary.lines === 1 ? "1 line" : `${summary.lines} lines`}
							{summary.warnings ? <Text style={{ color: t.amber }}>{` · ${summary.warnings === 1 ? "1 warning" : `${summary.warnings} warnings`}`}</Text> : null}
							{summary.errors ? <Text style={{ color: t.red }}>{` · ${summary.errors === 1 ? "1 error" : `${summary.errors} errors`}`}</Text> : null}
						</Text>
					) : null}
				</View>
				{body}
			</ScrollView>
			{!following ? (
				<View pointerEvents="box-none" style={styles.jumpDock}>
					<Button title="Jump to latest" icon={{ ios: "arrow.down", android: "arrow_downward" }} variant="secondary" onPress={jumpToLatest} />
				</View>
			) : null}
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	center: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: space.xxxl, backgroundColor: t.bgBase },
	listContent: { paddingHorizontal: gutter, paddingTop: space.sm, paddingBottom: space.xxxl },
	taskRow: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs },
	rowDivider: { borderTopWidth: rowDividerWidth, borderTopColor: t.borderSubtle },
	mark: { width: 18, alignItems: "center", justifyContent: "center" },
	markDot: { position: "absolute", right: -1, bottom: -1, width: 6, height: 6, borderRadius: 3, borderWidth: 1, borderColor: t.bgBase },
	taskName: { ...type.subheadline, flex: 1, minWidth: 0, color: t.textPrimary },
	taskState: { ...type.caption1, flexShrink: 0, color: t.textTertiary },
	taskTime: { ...type.caption1, flexShrink: 0, color: t.textTertiary, fontVariant: ["tabular-nums"] },
	failedText: { color: t.red },
	detailContent: { paddingBottom: space.huge * 2 },
	header: { gap: space.xs, paddingHorizontal: gutter, paddingTop: space.sm, paddingBottom: space.md, borderBottomWidth: rowDividerWidth, borderBottomColor: t.borderSubtle },
	headerLine: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm },
	headerState: { ...type.footnote, flexShrink: 1, color: t.textSecondary, fontVariant: ["tabular-nums"] },
	stop: { marginLeft: "auto" },
	command: { fontFamily: t.fontMono, color: t.textTertiary, fontSize: 12, lineHeight: 18 },
	summary: { ...type.caption1, color: t.textTertiary, fontVariant: ["tabular-nums"] },
	note: { ...type.footnote, color: t.textTertiary, paddingHorizontal: gutter, paddingVertical: space.md },
	spinner: { marginTop: space.xl },
	output: { paddingVertical: space.xs },
	truncated: { ...type.caption1, color: t.textFaint, paddingHorizontal: gutter, paddingBottom: space.xxs },
	line: { fontFamily: t.fontMono, color: t.textPrimary, fontSize: 12, lineHeight: 18, paddingHorizontal: gutter, paddingVertical: 1 },
	jumpDock: { position: "absolute", left: 0, right: 0, bottom: space.xxl, alignItems: "center" },
});

import { useIsFocused, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, FlatList, Image, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ApiError, computerUseScreenshot, getComputerUseTimeline, type ComputerUseEntry } from "../../lib/api";
import { computerUseSteps } from "../../lib/computerUse";
import type { ServerConfig } from "../../lib/config";
import { classifyConnectionFailure, shouldKeepPolling, userFacingError } from "../../lib/connectionError";
import { hostRouteMatches } from "../../lib/hostRoute";
import { Feather } from "../../lib/icons";
import { imageSourceForPlatform } from "../../lib/imageSource";
import { ImageViewer } from "../../lib/ImageViewer";
import { startSerialPoll } from "../../lib/session/serialPoll";
import { HostScope, useApp } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useTheme, useThemedStyles } from "../../lib/ThemeProvider";
import { gutter, iconSize, radius, space, type } from "../../lib/tokens";
import { EmptyState } from "../../lib/ui";
import { useForeground } from "../../lib/useForeground";

export default function ComputerUseScreen() {
	const { id, hostId } = useLocalSearchParams<{ id: string; hostId?: string }>();
	if (!hostId || !id) return <EmptyState icon="monitor" title="Open Computer use from a session" />;
	return <HostScope key={hostId} hostId={hostId}><SessionTimeline key={id} id={id} hostId={hostId} /></HostScope>;
}

function SessionTimeline({ id, hostId }: { id: string; hostId: string }) {
	const { config, currentHostId, connection } = useApp();
	if (!hostRouteMatches(hostId, currentHostId)) return <EmptyState icon="monitor" title="This session belongs to another machine" />;
	if (!config) return connection === "closed" ? <EmptyState icon="wifi-off" title="Machine offline" /> : <ActivityIndicator />;
	return <Timeline id={id} config={config} />;
}

type Step = ReturnType<typeof computerUseSteps>[number];

/** How long the daemon's LAN lockout lasts after a 429. */
const LOCKOUT_MS = 60_000;

function Timeline({ id, config }: { id: string; config: ServerConfig }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	const foreground = useForeground();
	const focused = useIsFocused();
	const [entries, setEntries] = useState<ComputerUseEntry[]>();
	const [error, setError] = useState<string>();
	// Bumped by each successful read, so a screenshot that failed while the
	// connection was down loads again once it is back.
	const [reads, setReads] = useState(0);
	const [opened, setOpened] = useState<Step>();
	// Bumped once a lockout (429) has passed, so polling starts again and a
	// refusal the lockout hid still clears the screen.
	const [resume, setResume] = useState(0);
	useEffect(() => {
		if (!foreground || !focused) return;
		const controller = new AbortController();
		let lockout: ReturnType<typeof setTimeout> | undefined;
		const stop = startSerialPoll(async () => {
			try {
				const next = await getComputerUseTimeline(config, id, controller.signal);
				if (controller.signal.aborted) return;
				setEntries(next);
				// Retention pruned the zoomed screenshot: close it with the list.
				setOpened((open) => {
					const shot = open?.screenshot;
					return shot && next.some((entry) => entry.screenshots?.includes(shot)) ? open : undefined;
				});
				setError(undefined);
				setReads((count) => count + 1);
			} catch (cause) {
				if (controller.signal.aborted) return;
				if (cause instanceof ApiError && cause.status === 404) {
					// The session is gone, or the route is: either way, stop showing what it served.
					setError(cause.code === "SESSION_NOT_FOUND" ? "This session no longer exists." : "Update Orchestrator on the paired computer to view its timeline.");
					setEntries(undefined);
					setOpened(undefined);
					stop();
				} else {
					setError(userFacingError(cause));
					if (cause instanceof ApiError && classifyConnectionFailure(cause.status) === "auth") {
						// The machine refused this phone: stop showing what it read before.
						setEntries(undefined);
						setOpened(undefined);
					}
					if (cause instanceof ApiError && !shouldKeepPolling(cause.status)) {
						stop();
						if (classifyConnectionFailure(cause.status) === "rate-limited") lockout = setTimeout(() => setResume((count) => count + 1), LOCKOUT_MS);
					}
				}
			}
		}, 2_000);
		return () => { controller.abort(); stop(); clearTimeout(lockout); };
	}, [config, focused, foreground, id, resume]);

	const steps = useMemo(() => computerUseSteps(entries ?? []), [entries]);
	const latest = steps.find((step) => step.screenshot);
	if (!steps.length) return <View style={styles.center}>
		{error ? <EmptyState icon="alert-triangle" title="Couldn’t load Computer use" message={error} />
			: entries ? <EmptyState icon="monitor" title="No computer use yet" message="Steps and screenshots will appear here when the agent uses the computer." />
			: <ActivityIndicator color={t.accent} />}
	</View>;

	return <>
		<FlatList
			style={styles.list}
			contentInsetAdjustmentBehavior="automatic"
			contentContainerStyle={{ paddingHorizontal: gutter, paddingTop: space.md, paddingBottom: insets.bottom + space.lg }}
			data={steps}
			keyExtractor={(step) => step.id}
			initialNumToRender={8}
			windowSize={5}
			ListHeaderComponent={<>
				{error ? <Text style={styles.error}>{error}</Text> : null}
				{latest?.screenshot ? <Pressable accessibilityRole="button" accessibilityLabel={`Open latest screenshot, ${latest.label}`} onPress={() => setOpened(latest)}>
					<Screenshot config={config} id={id} name={latest.screenshot} retryKey={reads} />
					<View style={styles.caption}><Text numberOfLines={1} style={[styles.meta, styles.fill]}>{latest.label}</Text><Text style={styles.meta}>{stepTime(latest.at)}</Text></View>
				</Pressable> : null}
				<Text accessibilityRole="header" style={styles.title}>Timeline</Text>
			</>}
			renderItem={({ item }) => <Pressable
				accessibilityRole={item.screenshot ? "button" : undefined}
				accessibilityHint={item.screenshot ? "Opens the screenshot" : undefined}
				disabled={!item.screenshot}
				onPress={() => setOpened(item)}
				style={({ pressed }) => [styles.row, pressed && { backgroundColor: t.bgElevatedHover }]}
			>
				{/* An icon, not the image: each screenshot is full size, too heavy
				    for a row over the relay or cellular. Tapping opens it. */}
				<View style={styles.thumb}><Feather name={item.screenshot ? "image" : "mouse-pointer"} size={iconSize.md} color={t.textSecondary} /></View>
				<View style={styles.fill}>
					<Text style={styles.label}>{item.label}</Text>
					{item.ranOn ? <Text style={styles.meta}>{item.ranOn}</Text> : null}
					{item.error ? <Text style={styles.error}>{item.error}</Text> : null}
				</View>
				<Text style={styles.meta}>{stepTime(item.at)}</Text>
			</Pressable>}
		/>
		{opened?.screenshot ? <ImageViewer visible name={opened.label} source={computerUseScreenshot(config, id, opened.screenshot)} onClose={() => setOpened(undefined)} /> : null}
	</>;
}

function stepTime(at: string) {
	const date = new Date(at);
	return date.toDateString() === new Date().toDateString()
		? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
		: date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function Screenshot({ config, id, name, retryKey }: { config: ServerConfig; id: string; name: string; retryKey: number }) {
	const styles = useThemedStyles(makeStyles);
	const t = useTheme();
	const source = useMemo(() => computerUseScreenshot(config, id, name), [config, id, name]);
	// A failure holds for this read only: the next read mounts the image again.
	const attempt = `${source.uri}\n${retryKey}`;
	const [failed, setFailed] = useState<string>();
	return <View style={styles.hero}>
		{failed === attempt ? <Feather name="image" color={t.textTertiary} size={iconSize.lg} /> :
			<Image source={imageSourceForPlatform(source)} resizeMode="contain" style={StyleSheet.absoluteFill} onError={() => setFailed(attempt)} />}
	</View>;
}

function makeStyles(t: Theme) {
	const frame = { alignItems: "center", justifyContent: "center", backgroundColor: t.bgSubtle, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault, overflow: "hidden" } as const;
	return StyleSheet.create({
		list: { flex: 1, backgroundColor: t.bgBase },
		center: { flex: 1, justifyContent: "center", alignItems: "center", padding: gutter },
		fill: { flex: 1 },
		hero: { ...frame, aspectRatio: 16 / 10, width: "100%", borderRadius: radius.md },
		thumb: { ...frame, width: 64, height: 40, borderRadius: radius.sm },
		caption: { flexDirection: "row", gap: space.sm, marginTop: space.sm },
		title: { ...type.title3, color: t.textPrimary, marginTop: space.lg, marginBottom: space.xs },
		row: { flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.md, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: t.borderSubtle },
		label: { ...type.headline, color: t.textPrimary },
		meta: { ...type.footnote, color: t.textSecondary, fontVariant: ["tabular-nums"] },
		error: { ...type.subheadline, color: t.red },
	});
}

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

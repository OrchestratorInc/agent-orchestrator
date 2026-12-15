import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { ActivityIndicator, Platform, StyleSheet, View } from "react-native";
import { ArtifactMedia } from "../lib/ArtifactMedia";
import { backOr } from "../lib/backNavigation";
import { isMediaPath } from "../lib/chat/mediaModel";
import { useRenderSource } from "../lib/chat/RenderFrame";
import { HostScope } from "../lib/store";
import type { Theme } from "../lib/theme";
import { useTheme, useThemedStyles } from "../lib/ThemeProvider";
import { toolbarIcon } from "../lib/toolbarIcon";
import { EmptyState } from "../lib/ui";

/**
 * A video an agent posted in its conversation, opened from its card: the
 * platform's player under a native bar titled with the video, presented
 * modally. iOS closes it from the bar or with a swipe down; Android's top app
 * bar has the system back.
 */
export default function MediaViewerRoute() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><MediaViewerPage /></HostScope> : <MediaViewerPage />;
}

function MediaViewerPage() {
	const router = useRouter();
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { path, title, details } = useLocalSearchParams<{ path?: string; title?: string; details?: string }>();
	const pageTitle = title || "Video";
	// A link can name any path; only a machine session's posted media loads here.
	const loadable = Boolean(path && isMediaPath(path));
	const { uri, headers, available } = useRenderSource(loadable && path ? path : "");
	const source = useMemo(() => (uri ? { uri, headers } : undefined), [uri, headers]);
	// "Try again" after a failed load remounts the player, which loads the file afresh.
	const [attempt, setAttempt] = useState(0);
	const headerItems = useMemo(() => Platform.OS === "ios" ? (
		<Stack.Toolbar placement="right">
			<Stack.Toolbar.Button icon={toolbarIcon("close")} accessibilityLabel="Close" onPress={() => backOr(router)} />
		</Stack.Toolbar>
	) : null, [router]);
	let body: React.ReactNode;
	if (!loadable) body = <View style={styles.center}><EmptyState icon="warning" title="This video can't be shown" message="Open it again from its conversation." /></View>;
	else if (!available) body = <View style={styles.center}><EmptyState icon="offline" title="Not connected" message="Connect to the machine this conversation runs on to watch it." /></View>;
	else if (!source) body = <View style={[styles.center, styles.centered]}><ActivityIndicator color={t.accent} /></View>;
	else body = <ArtifactMedia key={attempt} retry={() => setAttempt((n) => n + 1)} source={source} kind="video" active name={pageTitle} label={details || pageTitle} hint="Watch it in this conversation on your computer." />;
	return (
		<>
			<Stack.Screen options={{ title: pageTitle }} />
			{headerItems}
			{body}
		</>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	center: { flex: 1, backgroundColor: t.bgBase },
	centered: { alignItems: "center", justifyContent: "center" },
});

export { RouteErrorBoundary as ErrorBoundary } from "../lib/RouteErrorBoundary";

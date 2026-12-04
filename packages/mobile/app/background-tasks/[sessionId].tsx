import { useLocalSearchParams, useRouter } from "expo-router";
import { StyleSheet, View } from "react-native";
import { BackgroundTasksScreen } from "../../lib/backgroundTasks/BackgroundTaskScreens";
import { hostRouteMatches, machineState } from "../../lib/hostRoute";
import { MachineRejectedState } from "../../lib/MachineRejectedState";
import { HostScope, useApp } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useThemedStyles } from "../../lib/ThemeProvider";
import { space } from "../../lib/tokens";
import { Button, EmptyState } from "../../lib/ui";

/**
 * A session's background tasks, the desktop's side-panel tab: the list, or one
 * task's output when `taskId` names it. Only a machine's own chats have them.
 */
export default function BackgroundTasksRoute() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><BackgroundTasksContent /></HostScope> : <BackgroundTasksContent />;
}

function BackgroundTasksContent() {
	const { sessionId: rawId, taskId, hostId: routeHostId } = useLocalSearchParams<{ sessionId: string; taskId?: string; hostId?: string }>();
	const sessionId = String(rawId ?? "");
	const router = useRouter();
	const app = useApp();
	const styles = useThemedStyles(makeStyles);
	if (!hostRouteMatches(routeHostId, app.currentHostId)) {
		return <View style={styles.center}><EmptyState icon="terminal" title="These tasks belong to another machine" message="Open them from that machine's session." action={<Button title="Open board" icon={{ ios: "square.grid.2x2", android: "dashboard" }} onPress={() => router.navigate("/")} />} /></View>;
	}
	// A machine that refused this phone says so rather than spinning, even while
	// its config is still held (see machineState). A held config only keeps
	// "offline" away while the app reconnects.
	const machine = machineState(app);
	if (machine === "rejected") return <View style={styles.center}><MachineRejectedState /></View>;
	if (machine === "offline" && !app.config) return <View style={styles.center}><EmptyState icon="offline" title="Machine offline" message="Background tasks load once the app reconnects." /></View>;
	return <BackgroundTasksScreen config={app.config} machine={app.machine} sessionId={sessionId} hostId={routeHostId} taskId={taskId || undefined} />;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	center: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: space.xxxl, backgroundColor: t.bgBase },
});

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

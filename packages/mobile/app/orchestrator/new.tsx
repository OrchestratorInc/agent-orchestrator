import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { useOrchestratorModes } from "../../lib/orchestratorMode";
import { NewOrchestratorFlow } from "../../lib/orchestrator/NewOrchestratorFlow";
import { useApp } from "../../lib/store";
import { useTheme } from "../../lib/ThemeProvider";
import { EmptyState } from "../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/** New orchestrator, on the machine named by `hostId` or the first connected V2 machine. */
export default function NewOrchestratorScreen() {
	const t = useTheme();
	const router = useRouter();
	const params = useLocalSearchParams<{ hostId?: string }>();
	const { hostStates, refreshHost } = useApp();
	const modeOf = useOrchestratorModes();
	const host = useMemo(() => {
		const open = hostStates.filter((item) => item.connection === "open" && item.config && modeOf(item.hostId) === "v2");
		return open.find((item) => item.hostId === params.hostId) ?? open[0];
	}, [hostStates, modeOf, params.hostId]);
	const onCreated = useCallback(async (projectId: string, sessionId: string) => {
		if (!host) return;
		// Read the machine again first, so its chat opens under the new name and face.
		await Promise.race([refreshHost(host.hostId).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3000))]);
		router.replace({ pathname: "/session/[id]", params: { id: sessionId, projectId, hostId: host.hostId } });
	}, [host, refreshHost, router]);
	const onSetUpFailed = useCallback((projectId: string, message: string) => {
		if (!host) return;
		Alert.alert("Its chat didn't start", message);
		router.replace({ pathname: "/project/[id]", params: { id: projectId, hostId: host.hostId } });
	}, [host, router]);
	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			<Stack.Screen options={{ title: "New orchestrator" }} />
			{host?.config ? (
				<NewOrchestratorFlow key={host.hostId} config={host.config} machineName={host.name} projects={host.projects} onCreated={onCreated} onSetUpFailed={onSetUpFailed} />
			) : (
				<EmptyState icon="unplug" title="No Orchestrator V2 machine connected" />
			)}
		</View>
	);
}

const styles = StyleSheet.create({ screen: { flex: 1 } });

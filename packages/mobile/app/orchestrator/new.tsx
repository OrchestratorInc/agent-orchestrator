import { Stack, useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { CLOUD_HOST_ID } from "../../lib/cloud/mapping";
import { machineIssueTitle } from "../../lib/machineFreshness";
import { NewOrchestratorFlow } from "../../lib/orchestrator/NewOrchestratorFlow";
import { useOrchestratorPlaces } from "../../lib/orchestrator/useOrchestratorPlaces";
import { useApp } from "../../lib/store";
import { useTheme } from "../../lib/ThemeProvider";
import { useMachineIssues } from "../../lib/useMachineFreshness";
import { Button, EmptyState } from "../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/** New orchestrator, on a V2 machine or in Orchestrator Cloud: `hostId`'s first, when it can hold one. */
export default function NewOrchestratorScreen() {
	const t = useTheme();
	const router = useRouter();
	const navigation = useNavigation();
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	const { refreshHost } = useApp();
	const { refreshProjects, refreshSessions } = useCloud();
	const [making, setMaking] = useState<string>();
	const { places, offline, cloud, elsewhere } = useOrchestratorPlaces();
	const issues = useMachineIssues();
	const waitingId = offline.find(({ id }) => issues.has(id))?.id;
	const waitingFor = waitingId ? issues.get(waitingId) : undefined;
	const [retrying, setRetrying] = useState(false);
	const retry = () => {
		if (!waitingId) return;
		setRetrying(true);
		void refreshHost(waitingId).catch(() => {}).finally(() => setRetrying(false));
	};
	const newProject = (id: string) => router.push({ pathname: "/cloud/new-project", params: id === CLOUD_HOST_ID ? { placement: "cloud" } : { placement: "local", hostId: id } });

	// Setup can finish while another page is over this one: it goes on once this one shows again, and never after Back.
	const waiting = useRef<(() => void) | undefined>(undefined);
	const whenShown = useCallback((go: () => void) => {
		if (navigation.isFocused()) go();
		else waiting.current = go;
	}, [navigation]);
	useFocusEffect(useCallback(() => {
		const go = waiting.current;
		waiting.current = undefined;
		go?.();
	}, []));
	const onCreated = useCallback(async (placeId: string, projectId: string, sessionId: string) => {
		// Read its place again first, so its chat opens under the new name and face.
		const read = placeId === CLOUD_HOST_ID ? Promise.all([refreshProjects(), refreshSessions()]) : refreshHost(placeId);
		await Promise.race([read.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3000))]);
		whenShown(() => router.replace({ pathname: "/session/[id]", params: { id: sessionId, projectId, hostId: placeId, made: "1" } }));
	}, [refreshHost, refreshProjects, refreshSessions, router, whenShown]);
	const onSetUpFailed = useCallback((placeId: string, projectId: string, message: string) => {
		whenShown(() => {
			Alert.alert("Its chat didn't start", message);
			router.replace({ pathname: "/project/[id]", params: { id: projectId, hostId: placeId } });
		});
	}, [router, whenShown]);
	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			<Stack.Screen options={{ title: making ?? "New orchestrator" }} />
			{places.length ? (
				<NewOrchestratorFlow
					places={places}
					offline={offline}
					cloudReadiness={cloud}
					initialPlaceId={(places.find((item) => item.id === hostId) ?? places.find((item) => item.connected) ?? places[0]).id}
					elsewhere={elsewhere}
					issues={issues}
					onElsewhere={newProject}
					onMaking={setMaking}
					onCreated={onCreated}
					onSetUpFailed={onSetUpFailed}
				/>
			) : (
				<EmptyState
					icon="unplug"
					title={waitingFor ? machineIssueTitle(waitingFor) : "Nowhere to make an orchestrator"}
					action={waitingFor?.kind === "unreachable" || elsewhere.length ? (
						<>
							{waitingFor?.kind === "unreachable" ? <Button title="Retry" icon="refresh" loading={retrying} onPress={retry} /> : null}
							{elsewhere.map((item) => <Button key={item.id} title={`New project on ${item.label}`} variant="ghost" onPress={() => newProject(item.id)} />)}
						</>
					) : undefined}
				/>
			)}
		</View>
	);
}

const styles = StyleSheet.create({ screen: { flex: 1 } });

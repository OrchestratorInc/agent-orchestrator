import { Stack, useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { CLOUD_HOST_ID } from "../../lib/cloud/mapping";
import { useCloudProjectOffer } from "../../lib/cloud/useCanCreateCloudProject";
import { connectedSpawnHosts } from "../../lib/hostRoute";
import { useOrchestratorModes } from "../../lib/orchestratorMode";
import { NewOrchestratorFlow } from "../../lib/orchestrator/NewOrchestratorFlow";
import { PlaceChoice } from "../../lib/orchestrator/PlaceChoice";
import { useApp } from "../../lib/store";
import { useTheme } from "../../lib/ThemeProvider";
import { EmptyState } from "../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/**
 * New orchestrator, on the machine named by `hostId` or the first connected V2
 * machine. With somewhere else to choose, its first step offers it: another V2
 * machine, or a V1 machine or Orchestrator Cloud, which make a project instead.
 */
export default function NewOrchestratorScreen() {
	const t = useTheme();
	const router = useRouter();
	const navigation = useNavigation();
	const params = useLocalSearchParams<{ hostId?: string }>();
	const { hostStates, refreshHost } = useApp();
	const cloudOffered = useCloudProjectOffer() === "yes";
	const modeOf = useOrchestratorModes();
	const open = useMemo(() => connectedSpawnHosts(hostStates), [hostStates]);
	const v2 = open.filter((item) => modeOf(item.id) === "v2");
	const [chosenId, setChosenId] = useState<string>();
	const hostId = chosenId ?? (v2.find((item) => item.id === params.hostId) ?? v2[0])?.id;
	// Held from the first one shown, so a reconnect never swaps the machine under what was entered.
	useEffect(() => { if (hostId && !chosenId) setChosenId(hostId); }, [chosenId, hostId]);
	const live = hostStates.find((item) => item.hostId === hostId);
	const lastConfig = useRef(live?.config);
	if (live?.config) lastConfig.current = live.config;
	const config = live?.config ?? lastConfig.current;

	const places = [...v2, ...open.filter((item) => modeOf(item.id) !== "v2"), ...(cloudOffered ? [{ id: CLOUD_HOST_ID, label: "Cloud" }] : [])];
	const choosePlace = (id: string) => {
		if (v2.some((item) => item.id === id)) setChosenId(id);
		else router.push({ pathname: "/cloud/new-project", params: id === CLOUD_HOST_ID ? { placement: "cloud" } : { placement: "local", hostId: id } });
	};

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
	const onCreated = useCallback(async (projectId: string, sessionId: string) => {
		if (!hostId) return;
		// Read the machine again first, so its chat opens under the new name and face.
		await Promise.race([refreshHost(hostId).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3000))]);
		whenShown(() => router.replace({ pathname: "/session/[id]", params: { id: sessionId, projectId, hostId } }));
	}, [hostId, refreshHost, router, whenShown]);
	const onSetUpFailed = useCallback((projectId: string, message: string) => {
		if (!hostId) return;
		whenShown(() => {
			Alert.alert("Its chat didn't start", message);
			router.replace({ pathname: "/project/[id]", params: { id: projectId, hostId } });
		});
	}, [hostId, router, whenShown]);
	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			<Stack.Screen options={{ title: "New orchestrator" }} />
			{hostId && live && config ? (
				<NewOrchestratorFlow
					key={hostId}
					config={config}
					hostId={hostId}
					connected={v2.some((item) => item.id === hostId)}
					machineName={live.name}
					places={places.length > 1 ? <PlaceChoice places={places} selected={hostId} onSelect={choosePlace} /> : undefined}
					projects={live.projects}
					onCreated={onCreated}
					onSetUpFailed={onSetUpFailed}
				/>
			) : (
				<EmptyState icon="unplug" title="No Orchestrator V2 machine connected" />
			)}
		</View>
	);
}

const styles = StyleSheet.create({ screen: { flex: 1 } });

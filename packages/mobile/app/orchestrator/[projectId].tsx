import { Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { ensureOrchestratorChat, type DashboardSession } from "../../lib/api";
import { useExperiment } from "../../lib/experiments/store";
import { useOrchestratorModes } from "../../lib/orchestratorMode";
import { waitForOrchestratorChat } from "../../lib/orchestrator/ensureChat";
import { orchestratorPresentation } from "../../lib/orchestrator/identity";
import { OrchestratorDetails } from "../../lib/orchestrator/OrchestratorDetails";
import { ORCHESTRATOR_V2_EXPERIMENT } from "../../lib/orchestrator/useOrchestratorPresentation";
import { useApp } from "../../lib/store";
import { useTheme } from "../../lib/ThemeProvider";
import { EmptyState } from "../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/** A V2 orchestrator's details: its look, name, objective, routines, workers and repos. */
export default function OrchestratorDetailsScreen() {
	const t = useTheme();
	const router = useRouter();
	const navigation = useNavigation();
	const { projectId, hostId } = useLocalSearchParams<{ projectId: string; hostId?: string }>();
	const { hostStates, launchConductor, refreshHost } = useApp();
	const modeOf = useOrchestratorModes();
	const on = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const host = hostStates.find((item) => item.hostId === hostId);
	const project = host?.projects.find((item) => item.id === projectId);
	const presentation = project && host ? orchestratorPresentation(on ? modeOf(host.hostId) : "v1", project.name, project.identity) : undefined;
	const link = host?.orchestrators.find((item) => item.projectId === projectId && !item.isTerminal);
	const workers = useMemo(() => (link && host ? host.sessions.filter((session) => session.parentSessionId === link.id) : []), [host, link]);
	const [opening, setOpening] = useState(false);

	const openChat = useCallback(async () => {
		if (!host?.config || !projectId || opening) return;
		if (link && link.mode === "chat") {
			router.push({ pathname: "/session/[id]", params: { id: link.id, projectId, hostId: host.hostId } });
			return;
		}
		setOpening(true);
		try {
			const config = host.config;
			const chat = await waitForOrchestratorChat(() => ensureOrchestratorChat(config, projectId));
			// Its agent can't chat: it opens as the project's orchestrator always has.
			const sessionId = chat.kind === "open" ? chat.sessionId : (await launchConductor(projectId, false, undefined, host.hostId))?.id;
			// Left while it opened: whatever is showing now stays.
			if (sessionId && navigation.isFocused()) router.push({ pathname: "/session/[id]", params: { id: sessionId, projectId, hostId: host.hostId } });
		} catch (cause) {
			if (navigation.isFocused()) Alert.alert("Couldn't open the orchestrator", cause instanceof Error ? cause.message : String(cause));
		} finally {
			setOpening(false);
		}
	}, [host, launchConductor, link, navigation, opening, projectId, router]);
	const openWorker = useCallback((session: DashboardSession) => {
		if (!host) return;
		router.push({ pathname: "/session/[id]", params: { id: session.id, projectId: session.projectId, hostId: host.hostId } });
	}, [host, router]);

	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			<Stack.Screen options={{ title: presentation?.name ?? "Orchestrator" }} />
			{host?.config && projectId && presentation?.kind === "orchestrator" ? (
				<OrchestratorDetails
					key={`${host.hostId}/${projectId}`}
					config={host.config}
					projectId={projectId}
					presentation={presentation}
					machineName={host.name}
					projects={host.projects}
					workers={workers}
					onSaved={() => void refreshHost(host.hostId)}
					onOpenChat={() => void openChat()}
					onOpenWorker={openWorker}
				/>
			) : (
				<EmptyState icon="unplug" title="This orchestrator isn't available" />
			)}
		</View>
	);
}

const styles = StyleSheet.create({ screen: { flex: 1 } });

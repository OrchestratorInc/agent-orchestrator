import { Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { AoError } from "../../../shared/telemetry/ao-error";
import type { DashboardSession } from "../../lib/api";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { isCloudHost } from "../../lib/cloud/mapping";
import { userFacingError } from "../../lib/connectionError";
import { useExperiment } from "../../lib/experiments/store";
import { useOrchestratorModes } from "../../lib/orchestratorMode";
import { canManageCloudOrchestrator, useCloudOrchestrators, waitingOrchestrators } from "../../lib/orchestrator/backend";
import { waitForOrchestratorChat } from "../../lib/orchestrator/ensureChat";
import { orchestratorPresentation } from "../../lib/orchestrator/identity";
import { alertOpenFailure } from "../../lib/orchestrator/openFailure";
import { OrchestratorDetails } from "../../lib/orchestrator/OrchestratorDetails";
import { ORCHESTRATOR_V2_EXPERIMENT } from "../../lib/orchestrator/useOrchestratorPresentation";
import { useApp } from "../../lib/store";
import { useTheme } from "../../lib/ThemeProvider";
import { useMachineIssues } from "../../lib/useMachineFreshness";
import { EmptyState } from "../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/** A V2 orchestrator's details: its look, name, objective, routines, workers and repos. */
export default function OrchestratorDetailsScreen() {
	const t = useTheme();
	const router = useRouter();
	const navigation = useNavigation();
	const { projectId, hostId } = useLocalSearchParams<{ projectId: string; hostId?: string }>();
	const { hostStates, cloud, launchConductor, refreshHost, actionConfig } = useApp();
	const issue = useMachineIssues().get(hostId ?? "");
	const { org, projects: cloudProjects, refreshProjects } = useCloud();
	const cloudBackend = useCloudOrchestrators();
	const inCloud = isCloudHost(hostId);
	const modeOf = useOrchestratorModes();
	const on = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const machine = inCloud ? undefined : hostStates.find((item) => item.hostId === hostId);
	const host = inCloud ? cloud ?? undefined : machine;
	// A machine that drops has no route, but its page stays, with what was typed in it.
	const lastConfig = useRef(machine?.config);
	lastConfig.current = machine?.config ?? lastConfig.current;
	const latestActionConfig = useRef(actionConfig);
	latestActionConfig.current = actionConfig;
	const connect = useMemo(() => (inCloud || !hostId ? undefined : () => latestActionConfig.current(hostId)), [hostId, inCloud]);
	const backend = useMemo(() => (connect ? waitingOrchestrators(connect) : cloudBackend), [cloudBackend, connect]);
	const project = host?.projects.find((item) => item.id === projectId);
	const presentation = project && host ? orchestratorPresentation(on ? modeOf(host.hostId) : "v1", project.name, project.identity) : undefined;
	const link = host?.orchestrators.find((item) => item.projectId === projectId && !item.isTerminal);
	const workers = useMemo(() => {
		// Cloud names no session's parent: a project's sessions are its orchestrator's.
		if (inCloud) return host?.sessions.filter((session) => session.projectId === projectId) ?? [];
		return link && host ? host.sessions.filter((session) => session.parentSessionId === link.id) : [];
	}, [host, inCloud, link, projectId]);
	const [opening, setOpening] = useState(false);

	const openChat = useCallback(async () => {
		if (!host || !backend || !projectId || opening) return;
		if (link && link.mode === "chat") {
			router.push({ pathname: "/session/[id]", params: { id: link.id, projectId, hostId: host.hostId } });
			return;
		}
		setOpening(true);
		try {
			const chat = await waitForOrchestratorChat(() => backend.ensureChat(projectId));
			// Its agent can't chat: it opens as the project's orchestrator always has.
			const sessionId = chat.kind === "open" ? chat.sessionId : (await launchConductor(projectId, false, undefined, host.hostId))?.id;
			// Left while it opened: whatever is showing now stays.
			if (sessionId && navigation.isFocused()) router.push({ pathname: "/session/[id]", params: { id: sessionId, projectId, hostId: host.hostId } });
		} catch (cause) {
			if (navigation.isFocused()) alertOpenFailure(userFacingError(cause), cause instanceof AoError ? cause.code : undefined, () => router.push("/settings/cloud"));
		} finally {
			setOpening(false);
		}
	}, [backend, host, launchConductor, link, navigation, opening, projectId, router]);
	const openWorker = useCallback((session: DashboardSession) => {
		if (!host) return;
		router.push({ pathname: "/session/[id]", params: { id: session.id, projectId: session.projectId, hostId: host.hostId } });
	}, [host, router]);

	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			<Stack.Screen options={{ title: presentation?.name ?? "Orchestrator" }} />
			{host && backend && projectId && presentation?.kind === "orchestrator" ? (
				<OrchestratorDetails
					key={`${host.hostId}/${projectId}`}
					backend={backend}
					config={lastConfig.current ?? undefined}
					connect={connect}
					hostId={host.hostId}
					issue={issue}
					chatOpens={link?.mode === "chat"}
					opening={opening}
					projectId={projectId}
					presentation={presentation}
					machineName={inCloud ? "Cloud" : host.name}
					projects={host.projects}
					workers={workers}
					readOnly={inCloud && !canManageCloudOrchestrator(cloudProjects.find((item) => item.id === projectId), org?.role)}
					onSaved={() => void (inCloud ? refreshProjects() : refreshHost(host.hostId))}
					onRetry={() => refreshHost(host.hostId)}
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

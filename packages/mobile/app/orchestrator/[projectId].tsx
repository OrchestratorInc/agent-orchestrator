import { Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { AoError } from "../../../shared/telemetry/ao-error";
import type { DashboardSession } from "../../lib/api";
import { backOr } from "../../lib/backNavigation";
import { userFacingError } from "../../lib/connectionError";
import { CupertinoChevron } from "../../lib/cupertinoChevron";
import { HeaderPillButton, PillHeaderFrame, pillHeaderOptions } from "../../lib/headerPill";
import { waitForOrchestratorChat } from "../../lib/orchestrator/ensureChat";
import { alertOpenFailure } from "../../lib/orchestrator/openFailure";
import { OrchestratorDetails } from "../../lib/orchestrator/OrchestratorDetails";
import { orchestratorTextRoute } from "../../lib/orchestrator/textHandoff";
import { useOrchestratorTarget } from "../../lib/orchestrator/useOrchestratorTarget";
import { useApp } from "../../lib/store";
import { useTheme } from "../../lib/ThemeProvider";
import { iconSize } from "../../lib/tokens";
import { EmptyState } from "../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/** A V2 orchestrator's details: its look, name, objective, routines, workers and repos. */
export default function OrchestratorDetailsScreen() {
	return <PillHeaderFrame><OrchestratorDetailsPage /></PillHeaderFrame>;
}

function OrchestratorDetailsPage() {
	const t = useTheme();
	const router = useRouter();
	const navigation = useNavigation();
	const { projectId, hostId } = useLocalSearchParams<{ projectId: string; hostId?: string }>();
	const { launchConductor } = useApp();
	const { backend, config, host, inCloud, presentation, readOnly } = useOrchestratorTarget(projectId, hostId);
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

	const [nameHidden, setNameHidden] = useState(false);
	const name = presentation?.name ?? "Orchestrator";
	const titled = nameHidden || !presentation;
	const headerTitle = useMemo(() => {
		if (Platform.OS !== "android") return titled ? name : "";
		if (titled) return pillHeaderOptions().headerTitle;
		return () => <HeaderPillButton label="Back" testID="header-back" onPress={() => backOr(router)}><CupertinoChevron color={t.textPrimary} size={iconSize.lg} /></HeaderPillButton>;
	}, [name, router, t, titled]);

	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			<Stack.Screen options={{ title: name, headerTitle }} />
			{host && backend && projectId && presentation ? (
				<OrchestratorDetails
					key={`${host.hostId}/${projectId}`}
					backend={backend}
					config={config}
					projectId={projectId}
					presentation={presentation}
					machineName={inCloud ? "Cloud" : host.name}
					projects={host.projects}
					workers={workers}
					readOnly={readOnly}
					onOpenChat={() => void openChat()}
					onOpenWorker={openWorker}
					onNameHidden={setNameHidden}
					onEditLook={() => router.push({ pathname: "/sheets/orchestrator-look", params: { projectId, hostId: host.hostId } })}
					onOpenText={(field, text, onStored) => router.push(orchestratorTextRoute({ projectId, hostId: host.hostId, field }, { text, onStored }))}
				/>
			) : (
				<EmptyState icon="unplug" title="This orchestrator isn't available" />
			)}
		</View>
	);
}

const styles = StyleSheet.create({ screen: { flex: 1 } });

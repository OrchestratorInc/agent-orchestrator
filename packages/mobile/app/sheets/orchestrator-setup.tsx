import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { Platform } from "react-native";
import { backOr } from "../../lib/backNavigation";
import { useCloudOrchestrators, machineOrchestrators } from "../../lib/orchestrator/backend";
import { FirstOpenSetupSheet } from "../../lib/orchestrator/FirstOpenSetupSheet";
import { isCloudHost } from "../../lib/cloud/mapping";
import { SHEET_DISMISS_MS } from "../../lib/sheetHandoff";
import { releaseSheetResult, takeSheetResult } from "../../lib/sheetResult";
import { useApp } from "../../lib/store";

/** The name and look offered before a project first opens as an orchestrator. Closing it skips. */
export default function OrchestratorSetupRoute() {
	const router = useRouter();
	const navigation = useNavigation();
	const { configForHost } = useApp();
	const cloudBackend = useCloudOrchestrators();
	const { resultKey, projectId, hostId, name, color } = useLocalSearchParams<{ resultKey?: string; projectId: string; hostId: string; name: string; color?: string }>();
	const saved = useRef(false);
	useEffect(() => () => {
		const done = takeSheetResult<boolean>(resultKey);
		releaseSheetResult(resultKey);
		setTimeout(() => done?.(saved.current), Platform.OS === "ios" ? SHEET_DISMISS_MS : 0);
	}, [resultKey]);
	return (
		<FirstOpenSetupSheet
			identity={{ name: name ?? "", color: color ?? "" }}
			onSkip={() => backOr(router)}
			onSave={async (choice) => {
				const config = configForHost(hostId);
				const backend = isCloudHost(hostId) ? cloudBackend : config ? machineOrchestrators(config) : undefined;
				if (!backend) throw new Error("This machine isn't connected right now.");
				await backend.saveIdentity(projectId, choice);
				saved.current = true;
				// Closed while it saved: going back again would close the screen under it.
				if (navigation.isFocused()) backOr(router);
			}}
		/>
	);
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

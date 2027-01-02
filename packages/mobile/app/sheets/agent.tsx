import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo } from "react";
import { AgentPickerSheet } from "../../lib/AgentPickerSheet";
import { agentErrorCopy } from "../../lib/agentError";
import { rankAgents } from "../../lib/agentPicker";
import { getAgents, refreshAgents } from "../../lib/api";
import { haptics } from "../../lib/haptics";
import { releaseSheetResult, takeSheetResult } from "../../lib/sheetResult";
import { hostConfig, useAppSelector, useAppSnapshot } from "../../lib/store";
import { usePickerCatalog } from "../../lib/usePickerCatalog";
import { backOr } from "../../lib/backNavigation";

// The agent picker, as a native form sheet.
//
// It owns its catalog rather than receiving one from the spawn screen: a route
// can't be handed props, and fetching on open is the better behaviour anyway —
// the list is current every time it's shown. The spawn screen keeps its own copy
// only to label the trigger row and seed the default.
export default function AgentSheetRoute() {
	const router = useRouter();
	const { resultKey, selected, allowed, mode, hostId } = useLocalSearchParams<{ resultKey?: string; selected?: string; allowed?: string; mode?: string; hostId?: string }>();
	const config = useAppSelector((state) => hostConfig(state, hostId));
	const getAppState = useAppSnapshot();

	useEffect(() => () => releaseSheetResult(resultKey), [resultKey]);
	const machine = useAppSelector((state) => hostId ?? state.currentHostId);
	const read = useCallback((refresh: boolean) => {
		if (!config || hostConfig(getAppState(), hostId) !== config) return;
		return refresh ? refreshAgents(config) : getAgents(config);
	}, [config, getAppState, hostId]);
	const { catalog, error, refreshing, onRefresh } = usePickerCatalog(machine ?? "", read, agentErrorCopy, haptics.error);

	const title = mode === "chat" ? "Chat agent" : "Agent";
	const allowedSet = useMemo(() => allowed === undefined ? undefined : new Set(allowed.split("|").filter(Boolean)), [allowed]);
	const agents = useMemo(() => rankAgents(catalog).filter((agent) => !allowedSet || allowedSet.has(agent.id)), [catalog, allowedSet]);

	return (
		<>
			{/* The iOS bar's title; the route registers "Agent". */}
			<Stack.Screen options={{ title }} />
			<AgentPickerSheet
				agents={agents}
				selected={selected ?? ""}
				error={error}
				refreshing={refreshing}
				onRefresh={onRefresh}
				onClose={() => backOr(router)}
				onSelect={(id) => takeSheetResult<string>(resultKey)?.(id)}
				title={title}
				subtitle={mode === "chat" ? "Installed agents with a structured Chat controller." : "The CLI that runs this terminal session."}
			/>
		</>
	);
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

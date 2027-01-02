import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { AgentPickerSheet } from "../../lib/AgentPickerSheet";
import { agentErrorCopy } from "../../lib/agentError";
import { rankAgents } from "../../lib/agentPicker";
import { getAgents, refreshAgents } from "../../lib/api";
import { cloudAgentLabel, cloudOrchestratorAgents } from "../../lib/cloud/agents";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { isCloudHost } from "../../lib/cloud/mapping";
import { haptics } from "../../lib/haptics";
import { releaseSheetResult, takeSheetResult } from "../../lib/sheetResult";
import { hostConfig, useAppSelector, useAppSnapshot } from "../../lib/store";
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
	// Orchestrator Cloud's: the connected agents its orchestrators run on, as they are now.
	const onCloud = isCloudHost(hostId);
	const { connections, chatHarnesses, connectionsError, refreshConnections } = useCloud();
	useEffect(() => { if (onCloud) void refreshConnections(); }, [onCloud, refreshConnections]);

	const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof getAgents>> | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);

	useEffect(() => () => releaseSheetResult(resultKey), [resultKey]);

	useEffect(() => {
		if (!config || hostConfig(getAppState(), hostId) !== config) return;
		let cancelled = false;
		getAgents(config)
			.then((c) => {
				if (cancelled) return;
				setCatalog(c);
				setError(null);
			})
			.catch((e) => {
				if (!cancelled) setError(agentErrorCopy(e));
			});
		return () => {
			cancelled = true;
		};
	}, [config, getAppState, hostId]);

	async function onRefresh() {
		if (refreshing) return;
		if (onCloud) {
			setRefreshing(true);
			await refreshConnections().finally(() => setRefreshing(false));
			return;
		}
		if (!config) return;
		setRefreshing(true);
		try {
			// No success haptic: the refresh control already answered the pull.
			setCatalog(await refreshAgents(config));
			setError(null);
		} catch (e) {
			haptics.error();
			setError(agentErrorCopy(e));
		} finally {
			setRefreshing(false);
		}
	}

	const title = mode === "chat" ? "Chat agent" : "Agent";
	const allowedSet = useMemo(() => allowed === undefined ? undefined : new Set(allowed.split("|").filter(Boolean)), [allowed]);
	const agents = useMemo(() => {
		if (!onCloud) return rankAgents(catalog).filter((agent) => !allowedSet || allowedSet.has(agent.id));
		const connected = cloudOrchestratorAgents(connections, chatHarnesses).map((id) => ({ id, label: cloudAgentLabel(id) }));
		return rankAgents({ supported: connected, installed: connected, authorized: connected });
	}, [allowedSet, catalog, chatHarnesses, connections, onCloud]);

	return (
		<>
			{/* The iOS bar's title; the route registers "Agent". */}
			<Stack.Screen options={{ title }} />
			<AgentPickerSheet
				agents={agents}
				selected={selected ?? ""}
				error={onCloud ? connectionsError : error}
				refreshing={refreshing}
				onRefresh={onRefresh}
				onClose={() => backOr(router)}
				onSelect={(id) => takeSheetResult<string>(resultKey)?.(id)}
				title={title}
				empty={onCloud ? "No coding agents connected." : undefined}
				subtitle={onCloud ? "" : mode === "chat" ? "Installed agents with a structured Chat controller." : "The CLI that runs this terminal session."}
			/>
		</>
	);
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

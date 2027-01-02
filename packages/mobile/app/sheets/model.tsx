import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect } from "react";
import { getAgentModels, refreshAgentModels } from "../../lib/api";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { isCloudHost } from "../../lib/cloud/mapping";
import { agentModelCatalog, catalogAccount, invalidateAgentCatalog } from "../../lib/cloud/modelCatalog";
import { cloudModelCatalog } from "../../lib/cloud/spawnSource";
import { ModelPickerSheet } from "../../lib/ModelPickerSheet";
import { releaseSheetResult, takeSheetResult } from "../../lib/sheetResult";
import { hostConfig, useAppSelector, useAppSnapshot } from "../../lib/store";
import { usePickerCatalog } from "../../lib/usePickerCatalog";
import { backOr } from "../../lib/backNavigation";
import { userFacingError } from "../../lib/connectionError";

export default function ModelSheetRoute() {
	const router = useRouter();
	const { resultKey, agentId = "", projectId = "", selected = "", hostId } = useLocalSearchParams<{ resultKey?: string; agentId?: string; projectId?: string; selected?: string; hostId?: string }>();
	const isCloud = isCloudHost(hostId);
	const machine = useAppSelector((state) => hostId ?? state.currentHostId);
	const config = useAppSelector((state) => isCloud ? null : hostConfig(state, hostId));
	const getAppState = useAppSnapshot();
	const { client, org } = useCloud();
	const orgId = isCloud ? org?.id : undefined;
	const account = isCloud ? catalogAccount() : undefined;
	const scope = JSON.stringify([machine, orgId, account, agentId, projectId]);
	useEffect(() => () => releaseSheetResult(resultKey), [resultKey]);
	const read = useCallback((refresh: boolean, signal: AbortSignal) => {
		if (!agentId) return;
		if (isCloud) {
			if (!orgId || account !== catalogAccount()) return;
			if (refresh) invalidateAgentCatalog(orgId, agentId, account);
			return agentModelCatalog(client, orgId, agentId).then((models) => cloudModelCatalog(agentId, models));
		}
		if (!config || hostConfig(getAppState(), hostId) !== config) return;
		if (!refresh) return getAgentModels(config, agentId, projectId, signal);
		return refreshAgentModels(config, agentId, projectId).then((catalog) => {
			const discovering = catalog.refreshState === "refreshing" || catalog.refreshState === "queued";
			return discovering && !catalog.models?.length && !signal.aborted ? getAgentModels(config, agentId, projectId, signal) : catalog;
		});
	}, [account, agentId, client, config, getAppState, hostId, isCloud, orgId, projectId]);
	const picker = usePickerCatalog(scope, read, userFacingError);
	return <ModelPickerSheet key={scope} {...picker} selected={selected} onClose={() => backOr(router)} onSelect={(value) => takeSheetResult<string>(resultKey)?.(value)} />;
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

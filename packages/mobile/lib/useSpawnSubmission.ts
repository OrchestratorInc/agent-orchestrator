import { useLayoutEffect, useMemo, useRef } from "react";
import type { AgentModelCatalog, AgentModelInfo } from "./api";
import { cachedAgentCatalog, catalogAccount, cloudCatalogModels } from "./cloud/modelCatalog";
import { checkModelSelection, rejectsEffort } from "./modelSelection";
import type { SpawnOptions } from "./store";
import { spawnEffortChoices, spawnEffortToSend } from "./modelEffort";

export function useSpawnSubmission<T>({ start, scope, catalog, loading, projectModel, cloudOrgId, retry, effort, effortModel, usingStandIn, variant, projectEffort, cloud, cloudStartsDefault }: {
	start: (request: SpawnOptions) => Promise<T>;
	scope: string;
	projectModel?: string;
	cloudOrgId?: string;
	retry?: () => void;
	catalog?: AgentModelCatalog;
	loading: boolean;
	effort?: string;
	effortModel?: AgentModelInfo;
	usingStandIn: boolean;
	variant: boolean;
	projectEffort?: string;
	cloud: boolean;
	cloudStartsDefault: boolean;
}) {
	const picked = variant ? undefined : effort;
	const effortChoices = useMemo(() => {
		const choices = spawnEffortChoices(effortModel, variant ? undefined : picked ?? projectEffort);
		return rejectsEffort(effortModel?.efforts, picked) ? choices.map((choice) => ({ ...choice, selected: false })) : choices;
	}, [projectEffort, picked, effortModel, variant]);
	const chosenEffort = variant ? undefined : picked ?? spawnEffortToSend(effortChoices, undefined, effortModel, usingStandIn, cloud && !cloudStartsDefault);

	// Draft persistence can cross a refresh or an A → B → A switch.
	const account = cloud ? catalogAccount() : undefined;
	const binding = useMemo(() => ({ scope, account }), [scope, account]);
	const current = useRef({ binding, catalog, loading, projectModel });
	useLayoutEffect(() => {
		current.current = { binding, catalog, loading, projectModel };
		return () => { current.current.loading = true; };
	}, [binding, catalog, loading, projectModel]);
	const spawn = async (request: SpawnOptions) => {
		const now = current.current;
		if (binding !== now.binding || (cloud && account !== catalogAccount()) || now.loading) {
			throw new Error("The agent or account changed. Check the selection and try again.");
		}
		const list = now.catalog;
		if (request.model || request.effort) {
			const shared = cloudOrgId && request.harness ? cachedAgentCatalog(cloudOrgId, request.harness) : undefined;
			if (!list || (cloudOrgId && !shared) || list.stale || list.refreshState === "error" || list.refreshState === "refreshing" || list.refreshState === "queued") {
				retry?.();
				throw new Error("Couldn’t confirm the model list. Check the selection and try again.");
			}
			const models = shared ? cloudCatalogModels(shared) : list.models;
			checkModelSelection(request.harness, models, request.model || now.projectModel, request.effort, list.selectionMode !== "catalog" || list.allowCustom);
		}
		return start(request);
	};
	return { effortChoices, chosenEffort, spawn };
}

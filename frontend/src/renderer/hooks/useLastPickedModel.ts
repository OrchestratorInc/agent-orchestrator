import { useEffect } from "react";
import { claudeChoiceModel } from "../lib/agent-model-choices";
import { cloudCatalogModel } from "../lib/cloud-model-catalog";
import { adoptLastRunModel, useLastModels } from "../lib/last-models";

/**
 * The model a person last picked for an agent, in any chat or New Task, as this catalog lists it, or
 * "". A model that only ran by default is never one. `lastRun` stands in once for picks made before
 * they were remembered, unless it is a default.
 */
export function useLastPickedModel({ agent, scope, models, cloudModels, ready, lastRun, agentDefault, newSessionDefault }: {
	agent: string;
	scope: string;
	models: Array<{ id: string; label: string }>;
	cloudModels?: ReadonlyArray<{ id: string; description?: string; providerId?: string }>;
	ready: boolean;
	lastRun: string;
	agentDefault?: string;
	newSessionDefault?: string;
}): string {
	const picked = useLastModels()[agent];
	const ranByDefault = lastRun === agentDefault || lastRun === newSessionDefault;
	useEffect(() => {
		if (agent && ready) adoptLastRunModel(scope, agent, ranByDefault ? "" : lastRun);
	}, [agent, lastRun, ranByDefault, ready, scope]);
	if (!picked) return "";
	const cloudID = scope === "cloud" ? cloudCatalogModel(cloudModels ?? [], picked)?.id ?? picked : "";
	const listed = scope === "cloud"
		? models.find((model) => model.id === cloudID)
		: models.find((model) => model.id === picked) ?? (agent === "claude-code" ? claudeChoiceModel(models)?.(picked) : undefined);
	return listed?.id ?? "";
}

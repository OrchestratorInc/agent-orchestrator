import { useEffect, useMemo, useState } from "react";
import { AUTOMATIC_MODEL, type AgentSwitchTarget } from "../agentSwitch";
import type { AgentSwitchMenu } from "../chat/useAgentSwitchMenu";
import { useExperiment } from "../experiments/store";
import type { SpawnAgentModels } from "../spawn-composer-controls.types";
import { MENU_MODEL_LIMIT, menuModels } from "../spawnModel";
import type { CloudClient } from "./client";
import { agentModelCatalog } from "./modelCatalog";
import { cloudModelCatalog } from "./spawnSource";

/**
 * The model menu's "Other agents" for a Cloud session: each agent it can be
 * handed to, opening onto its models as Cloud's new task menu lists them (the
 * control plane's catalog for the agent, which needs no worker). An agent
 * whose catalog can't be read offers its default model alone.
 */
export function useCloudAgentSwitchMenu({ client, orgId, agents }: {
	client: Pick<CloudClient, "listAgentModels">;
	orgId: string | undefined;
	/** Undefined or empty: no menu. */
	agents: readonly AgentSwitchTarget[] | undefined;
}): AgentSwitchMenu | undefined {
	const [models, setModels] = useState<Record<string, SpawnAgentModels>>({});
	const [allModels, setAllModels] = useState<Record<string, SpawnAgentModels>>({});
	const pickerOn = useExperiment("model-picker");
	const ids = useMemo(() => (agents ?? []).map((agent) => agent.id).join("|"), [agents]);
	useEffect(() => {
		if (!orgId || !ids) return;
		let cancelled = false;
		for (const id of ids.split("|")) {
			void agentModelCatalog(client, orgId, id).then(
				(catalog) => cloudModelCatalog(id, catalog).models,
				() => [],
			).then((listed) => {
				if (cancelled) return;
				setModels((current) => ({ ...current, [id]: menuModels(listed, AUTOMATIC_MODEL, MENU_MODEL_LIMIT, id) }));
				if (pickerOn) setAllModels((current) => ({ ...current, [id]: menuModels(listed, AUTOMATIC_MODEL, Number.POSITIVE_INFINITY, id) }));
			});
		}
		return () => { cancelled = true; };
	}, [client, ids, orgId, pickerOn]);
	return useMemo(() => (agents?.length ? { agents: [...agents], models, allModels } : undefined), [agents, models, allModels]);
}

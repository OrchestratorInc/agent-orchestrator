import { useEffect, useMemo } from "react";
import type { AgentSwitchTarget } from "../agentSwitch";
import type { AgentSwitchMenu } from "../chat/useAgentSwitchMenu";
import { switchModels, useSwitchModels } from "../chat/useSwitchModels";
import type { CloudClient } from "./client";
import { agentModelCatalog, catalogAccount } from "./modelCatalog";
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
	const ids = useMemo(() => (agents ?? []).map((agent) => agent.id).join("|"), [agents]);
	const account = catalogAccount();
	const { show, models, allModels } = useSwitchModels(JSON.stringify([account, orgId, ids]));
	useEffect(() => {
		if (!orgId || !ids) return;
		let cancelled = false;
		for (const id of ids.split("|")) {
			void agentModelCatalog(client, orgId, id).then(
				(catalog) => cloudModelCatalog(id, catalog).models,
				() => [],
			).then((listed) => {
				if (!cancelled && account === catalogAccount()) show(id, switchModels(id, listed));
			});
		}
		return () => { cancelled = true; };
	}, [account, client, ids, orgId, show]);
	return useMemo(() => (orgId && agents?.length ? { agents: [...agents], models, allModels } : undefined), [agents, models, allModels, orgId]);
}

import { useEffect, useMemo, useState } from "react";
import { AUTOMATIC_MODEL, type AgentSwitchTarget, type PendingAgentSwitch } from "../agentSwitch";
import type { AgentModelInfo } from "../api";
import type { AgentSwitchMenu } from "../chat/useAgentSwitchMenu";
import type { ChatModel } from "../chat/types";
import type { SpawnAgentModels } from "../spawn-composer-controls.types";
import { MENU_MODEL_LIMIT, menuModels, wholeMenuModels } from "../spawnModel";
import type { CloudClient } from "./client";
import { listsModelVariants } from "../../../shared/models/model-variants";
import { agentModelCatalog, chatCatalogModels, isReleaseCatalog, namedCloudModels } from "./modelCatalog";
import { cloudModelCatalog } from "./spawnSource";

/**
 * The model menu's "Other agents" for a Cloud session: each agent it can be
 * handed to, opening onto its models as Cloud's new task menu lists them (the
 * control plane's catalog for the agent, which needs no worker). An agent
 * whose catalog can't be read offers its default model alone.
 */
export function useCloudAgentSwitchMenu({ client, orgId, agents, picked }: {
	client: Pick<CloudClient, "listAgentModels">;
	orgId: string | undefined;
	/** Undefined or empty: no menu. */
	agents: readonly AgentSwitchTarget[] | undefined;
	/** The agent waiting for the next message. */
	picked?: PendingAgentSwitch;
}): AgentSwitchMenu | undefined {
	const [models, setModels] = useState<Record<string, SpawnAgentModels>>({});
	const [allModels, setAllModels] = useState<Record<string, () => SpawnAgentModels>>({});
	const [listings, setListings] = useState<Record<string, AgentModelInfo[]>>({});
	const [chatModels, setChatModels] = useState<Record<string, ChatModel[]>>({});
	const ids = useMemo(() => (agents ?? []).map((agent) => agent.id).join("|"), [agents]);
	useEffect(() => {
		if (!orgId || !ids) return;
		let cancelled = false;
		for (const id of ids.split("|")) {
			void agentModelCatalog(client, orgId, id).then(
				(catalog) => ({ listed: cloudModelCatalog(id, catalog).models, chat: namedCloudModels(id, chatCatalogModels(id, catalog, !isReleaseCatalog(catalog))) }),
				() => ({ listed: [], chat: [] }),
			).then(({ listed, chat }) => {
				if (cancelled) return;
				setListings((current) => ({ ...current, [id]: listed }));
				setChatModels((current) => ({ ...current, [id]: chat }));
				setModels((current) => ({ ...current, [id]: menuModels(listed, AUTOMATIC_MODEL, MENU_MODEL_LIMIT, id) }));
				setAllModels((current) => ({ ...current, [id]: () => wholeMenuModels(listed, AUTOMATIC_MODEL, id) }));
			});
		}
		return () => { cancelled = true; };
	}, [client, ids, orgId]);
	// An agent that lists a model once per effort (AGY) shows the picked effort's row as its model's.
	const variant = picked?.model && listsModelVariants(picked.harness) ? picked.model : undefined;
	const variantOf = variant ? picked?.harness : undefined;
	const shown = useMemo(() => {
		const listed = variantOf ? listings[variantOf] : undefined;
		if (!variant || !variantOf || !listed) return { models, allModels };
		return {
			models: { ...models, [variantOf]: menuModels(listed, variant, MENU_MODEL_LIMIT, variantOf) },
			allModels: { ...allModels, [variantOf]: () => wholeMenuModels(listed, variant, variantOf) },
		};
	}, [allModels, listings, models, variant, variantOf]);
	return useMemo(() => (agents?.length ? { agents: [...agents], ...shown, chatModels } : undefined), [agents, chatModels, shown]);
}

import { useEffect, useState } from "react";
import { getAgentModels, type AgentModelInfo } from "./api";
import type { CloudClient } from "./cloud/client";
import { agentModelCatalog, isReleaseCatalog } from "./cloud/modelCatalog";
import { cloudNewTaskCatalog } from "./cloud/spawnSource";
import { useReleaseCatalogRereads } from "./cloud/useReleaseCatalogRereads";
import type { ServerConfig } from "./config";
import { createAgentModelCache } from "./spawnLoads";

type Lists = Record<string, AgentModelInfo[]>;
const EMPTY: Lists = {};

export function useSpawnModelLists({ config, scope: source, accountId, agentIds, reloadKey, cloudSelected, cloudOrgId, client, cloudPickedListRelease }: {
	config: ServerConfig | null;
	scope: string;
	accountId?: string;
	agentIds: string;
	reloadKey: number;
	cloudSelected: boolean;
	cloudOrgId?: string;
	client: Pick<CloudClient, "listAgentModels">;
	cloudPickedListRelease: boolean;
}) {
	const scope = JSON.stringify([source, accountId]);
	const [cache] = useState(createAgentModelCache);
	const [loaded, setLoaded] = useState<{ key: string; lists: Lists; release?: Record<string, boolean> }>();
	const key = JSON.stringify([scope, agentIds]);
	const shown = loaded?.key === key ? loaded : undefined;
	const release = Object.values(shown?.release ?? {}).some(Boolean);
	const cloudRereads = useReleaseCatalogRereads(cloudSelected && (release || cloudPickedListRelease));

	useEffect(() => {
		if (!agentIds || !cloudSelected || !cloudOrgId) return;
		let cancelled = false;
		for (const id of agentIds.split("|")) {
			void agentModelCatalog(client, cloudOrgId, id, { rereadRelease: cloudRereads > 0 }).then((catalog) => {
				if (cancelled) return;
				const models = cloudNewTaskCatalog(id, catalog).models;
				setLoaded((previous) => {
					const current = previous?.key === key ? previous : undefined;
					return {
						key,
						lists: { ...current?.lists, [id]: models },
						release: { ...current?.release, [id]: isReleaseCatalog(catalog) },
					};
				});
			}).catch(() => {});
		}
		return () => { cancelled = true; };
	}, [agentIds, client, cloudOrgId, cloudRereads, cloudSelected, key]);

	useEffect(() => {
		if (!agentIds || cloudSelected) return;
		const ids = agentIds.split("|");
		const missing = cache.missing(scope, ids);
		const lists = cache.lists(ids);
		setLoaded((previous) => previous?.key === key && previous.lists === lists ? previous : { key, lists });
		if (!config || !missing.length) return;
		const polling = new AbortController();
		for (const id of missing) {
			void getAgentModels(config, id, undefined, polling.signal).then((catalog) => {
				if (polling.signal.aborted || (catalog.refreshState === "error" && !catalog.models?.length)) return;
				cache.record(scope, id, catalog.models ?? []);
				setLoaded({ key, lists: cache.lists(ids) });
			}).catch(() => {});
		}
		return () => polling.abort();
	}, [agentIds, cache, cloudSelected, config, key, reloadKey, scope]);

	return { agentModelLists: shown?.lists ?? EMPTY, cloudRereads };
}

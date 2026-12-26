import { useCallback, useMemo, useState } from "react";
import { AUTOMATIC_MODEL, type AgentFastModels } from "../agentSwitch";
import type { AgentModelInfo } from "../api";
import type { SpawnAgentModels } from "../spawn-composer-controls.types";
import { MENU_MODEL_LIMIT, menuModels, wholeMenuModels } from "../spawnModel";

export function switchModels(id: string, models: AgentModelInfo[], fast?: AgentFastModels) {
	return {
		menu: menuModels(models, AUTOMATIC_MODEL, MENU_MODEL_LIMIT, id),
		all: () => wholeMenuModels(models, AUTOMATIC_MODEL, id),
		fast,
	};
}

type Catalog = ReturnType<typeof switchModels>;

export function useSwitchModels(scope: string) {
	const [loaded, setLoaded] = useState<{ scope: string; catalogs: Record<string, Catalog> }>();
	const show = useCallback((id: string, catalog: Catalog) => {
		setLoaded((previous) => {
			const catalogs = previous?.scope === scope ? previous.catalogs : {};
			return catalogs[id] === catalog ? previous : { scope, catalogs: { ...catalogs, [id]: catalog } };
		});
	}, [scope]);
	const catalogs = loaded?.scope === scope ? loaded.catalogs : undefined;
	return useMemo(() => {
		const models: Record<string, SpawnAgentModels> = {};
		const allModels: Record<string, () => SpawnAgentModels> = {};
		const fast: Record<string, AgentFastModels> = {};
		for (const [id, catalog] of Object.entries(catalogs ?? {})) {
			models[id] = catalog.menu;
			allModels[id] = catalog.all;
			if (catalog.fast) fast[id] = catalog.fast;
		}
		return { show, models, allModels, fast };
	}, [catalogs, show]);
}

import { useEffect, useMemo, useRef, useState } from "react";
import { rankAgents } from "../agentPicker";
import { AUTOMATIC_MODEL, agentSwitchTargets, type AgentFastModels, type AgentSwitchTarget } from "../agentSwitch";
import { getAgentModels, getAgents, getSettings } from "../api";
import type { ServerConfig } from "../config";
import { createReadMemo } from "../reuseOnReturn";
import { STANDALONE_PROJECT } from "../projectFilter";
import type { ChatModel } from "./types";
import type { SpawnAgentModels } from "../spawn-composer-controls.types";
import { MENU_MODEL_LIMIT, menuModels, wholeMenuModels } from "../spawnModel";

export type AgentSwitchMenu = {
	/** The agents the session can be handed to; never the running one. */
	agents: AgentSwitchTarget[];
	/** Each agent's models as the new task's menu lists them. */
	models: Readonly<Record<string, SpawnAgentModels>>;
	/** Each agent's every model, built when asked for (wholeMenuModels). */
	allModels?: Readonly<Record<string, () => SpawnAgentModels>>;
	/** Each agent's models as a chat running it lists them (Cloud), for the effort control. */
	chatModels?: Readonly<Record<string, ChatModel[]>>;
	/** Each agent's models with a Fast mode, so a switch to one can start in it. */
	fast?: Readonly<Record<string, AgentFastModels>>;
};

/**
 * The model menu's "Other agents": every agent this Chat can be handed to,
 * each with its models listed as the new task's menu lists them. Loaded when
 * the screen opens so the native menu shows them at once, and not again when
 * only the connection came back (see reuseOnReturn.ts): they rarely change,
 * and on a slow link their reads held up everything the screen needed.
 */
export function useAgentSwitchMenu({ cfg, current, projectId, enabled }: {
	cfg: ServerConfig | null;
	current: string;
	projectId?: string;
	enabled: boolean;
}): AgentSwitchMenu | undefined {
	const [agents, setAgents] = useState<AgentSwitchTarget[]>();
	const [models, setModels] = useState<Record<string, SpawnAgentModels>>({});
	const [allModels, setAllModels] = useState<Record<string, () => SpawnAgentModels>>({});
	const [fast, setFast] = useState<Record<string, AgentFastModels>>({});
	const catalogProject = projectId && projectId !== STANDALONE_PROJECT ? projectId : undefined;
	// What each agent list and model list read returned, by key (reuseOnReturn.ts).
	const [readAgents] = useState(() => createReadMemo<AgentSwitchTarget[]>());
	const [readModels] = useState(() => createReadMemo<SpawnAgentModels>());
	const [readAllModels] = useState(() => createReadMemo<() => SpawnAgentModels>());
	// Which of an agent's models have a Fast mode, kept and recalled with its list.
	const [readFast] = useState(() => createReadMemo<AgentFastModels>());

	useEffect(() => {
		if (!enabled || !current) { setAgents(undefined); return; }
		// The connection drops on every app switch: the menu keeps the agents it
		// listed until the verified one is back and lists them again.
		if (!cfg) return;
		const key = `agents|${machineOf(cfg)}|${current}`;
		// Listed for this agent a moment ago: shown again, not the list read for
		// the agent the chat ran before.
		const kept = readAgents.recall(key);
		if (kept) { setAgents(kept.value); return; }
		let cancelled = false;
		Promise.all([getAgents(cfg), getSettings(cfg)])
			.then(([catalog, settings]) => {
				if (cancelled) return;
				const listed = agentSwitchTargets(rankAgents(catalog), current, settings.chatHarnesses);
				readAgents.mark(key, listed);
				setAgents(listed);
			})
			.catch(() => { if (!cancelled) setAgents(undefined); });
		return () => { cancelled = true; };
	}, [cfg, current, enabled, readAgents]);

	const targets = useMemo(() => (agents ?? []).map((agent) => agent.id).join("|"), [agents]);
	// What the model lists were read for: other agents or another project start
	// them over, a connection dropped and verified again does not.
	const modelsFor = useRef("");
	useEffect(() => {
		const listing = `${catalogProject ?? ""}|${targets}`;
		if (modelsFor.current !== listing) {
			modelsFor.current = listing;
			setModels({});
			setAllModels({});
			setFast({});
		}
		if (!cfg || !targets) return;
		let cancelled = false;
		// getAgentModels keeps polling while an agent is still discovering its
		// catalog: each agent's models show as soon as they arrive, so one slow
		// agent does not hold the others back, and leaving stops the polling.
		const abort = new AbortController();
		const machine = machineOf(cfg);
		for (const id of targets.split("|")) {
			// A list read a moment ago is shown again (it may have been cleared
			// above, when the other agents changed); one cut off when the app left
			// is read again.
			const key = `models|${machine}|${catalogProject ?? ""}|${id}`;
			const kept = readModels.recall(key);
			if (kept) {
				setModels((current) => current[id] === kept.value ? current : { ...current, [id]: kept.value });
				const keptAll = readAllModels.recall(key);
				if (keptAll) setAllModels((current) => current[id] === keptAll.value ? current : { ...current, [id]: keptAll.value });
				const keptFast = readFast.recall(key);
				if (keptFast) setFast((current) => current[id] === keptFast.value ? current : { ...current, [id]: keptFast.value });
				if (keptAll) continue;
			}
			void getAgentModels(cfg, id, catalogProject, abort.signal)
				.then((catalog) => {
					if (cancelled) return;
					const reported = catalog?.models ?? [];
					const listed = menuModels(reported, AUTOMATIC_MODEL, MENU_MODEL_LIMIT, id);
					const all = () => wholeMenuModels(reported, AUTOMATIC_MODEL, id);
					const fastModels: AgentFastModels = {
						models: reported.filter((model) => model.supportsFast).map((model) => model.id),
						byDefault: Boolean(reported.find((model) => model.isDefault)?.supportsFast),
					};
					// Only a list worth keeping: a failed or empty read is read again
					// on the next return rather than showing "Automatic" alone for minutes.
					if (catalog?.refreshState !== "error" && catalog?.models?.length) {
						readModels.mark(key, listed);
						readAllModels.mark(key, all);
						readFast.mark(key, fastModels);
					}
					setModels((current) => ({ ...current, [id]: listed }));
					setAllModels((current) => ({ ...current, [id]: all }));
					setFast((current) => ({ ...current, [id]: fastModels }));
				}, () => {
					if (cancelled) return;
					setModels((current) => ({ ...current, [id]: menuModels([], AUTOMATIC_MODEL) }));
				});
		}
		return () => { cancelled = true; abort.abort(); };
	}, [catalogProject, cfg, targets, readModels, readAllModels, readFast]);

	// Never the running agent, even one listed before the chat moved to it while
	// the connection was away (and the list could not be read again).
	const offered = useMemo(() => agents?.filter((agent) => agent.id !== current), [agents, current]);
	return useMemo(() => (offered?.length ? { agents: offered, models, allModels, fast } : undefined), [offered, models, allModels, fast]);
}

/** The machine a read belongs to, whichever of its routes it went over. */
function machineOf(cfg: ServerConfig): string {
	return cfg.hostId || `${cfg.host}:${cfg.httpPort}`;
}

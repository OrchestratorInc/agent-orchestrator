import { useEffect, useMemo, useReducer, useState } from "react";
import { rankAgents } from "../agentPicker";
import { agentSwitchTargets, type AgentFastModels, type AgentSwitchTarget } from "../agentSwitch";
import { getAgentModels, getAgents, getSettings } from "../api";
import type { ServerConfig } from "../config";
import { createReadMemo } from "../reuseOnReturn";
import { STANDALONE_PROJECT } from "../projectFilter";
import type { SpawnAgentModels } from "../spawn-composer-controls.types";
import { switchModels, useSwitchModels } from "./useSwitchModels";

export type AgentSwitchMenu = {
	requestModels?: () => void;
	/** The agents the session can be handed to; never the running one. */
	agents: AgentSwitchTarget[];
	/** Each agent's models as the new task's menu lists them. */
	models: Readonly<Record<string, SpawnAgentModels>>;
	/** Each agent's every model, built when asked for (wholeMenuModels). */
	allModels?: Readonly<Record<string, () => SpawnAgentModels>>;
	/** Each agent's models with a Fast mode, so a switch to one can start in it. */
	fast?: Readonly<Record<string, AgentFastModels>>;
};

export function useAgentSwitchMenu({ cfg, current, projectId, enabled }: {
	cfg: ServerConfig | null;
	current: string;
	projectId?: string;
	enabled: boolean;
}): AgentSwitchMenu | undefined {
	const [requested, requestModels] = useReducer(() => true, false);
	const [listedAgents, setAgents] = useState<{ machine: string; agents: AgentSwitchTarget[] }>();
	const machine = cfg ? machineOf(cfg) : listedAgents?.machine;
	const agents = enabled && current && listedAgents?.machine === machine ? listedAgents?.agents : undefined;
	const catalogProject = projectId && projectId !== STANDALONE_PROJECT ? projectId : undefined;
	// What each agent list and model list read returned, by key (reuseOnReturn.ts).
	const [readAgents] = useState(() => createReadMemo<AgentSwitchTarget[]>());
	const [readModels] = useState(() => createReadMemo<ReturnType<typeof switchModels>>());

	useEffect(() => {
		if (!enabled || !current) { setAgents(undefined); return; }
		// The connection drops on every app switch: the menu keeps the agents it
		// listed until the verified one is back and lists them again.
		if (!cfg) return;
		const machine = machineOf(cfg);
		const key = `agents|${machine}|${current}`;
		// Listed for this agent a moment ago: shown again, not the list read for
		// the agent the chat ran before.
		const kept = readAgents.recall(key);
		if (kept) {
			setAgents((previous) => previous?.machine === machine && previous.agents === kept.value ? previous : { machine, agents: kept.value });
			return;
		}
		let cancelled = false;
		Promise.all([getAgents(cfg), getSettings(cfg)])
			.then(([catalog, settings]) => {
				if (cancelled) return;
				const listed = agentSwitchTargets(rankAgents(catalog), current, settings.chatHarnesses);
				readAgents.mark(key, listed);
				setAgents({ machine, agents: listed });
			})
			.catch(() => { if (!cancelled) setAgents(undefined); });
		return () => { cancelled = true; };
	}, [cfg, current, enabled, readAgents]);

	const targets = useMemo(() => (agents ?? []).map((agent) => agent.id).join("|"), [agents]);
	// What the model lists were read for: other agents or another project start
	// them over, a connection dropped and verified again does not.
	const { show, models, allModels, fast } = useSwitchModels(JSON.stringify([machine, catalogProject, targets]));
	useEffect(() => {
		if (!cfg || !targets || !requested) return;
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
				show(id, kept.value);
				continue;
			}
			void getAgentModels(cfg, id, catalogProject, abort.signal)
				.then((catalog) => {
					if (cancelled) return;
					const reported = catalog?.models ?? [];
					const listed = switchModels(id, reported, {
						models: reported.filter((model) => model.supportsFast).map((model) => model.id),
						byDefault: Boolean(reported.find((model) => model.isDefault)?.supportsFast),
					});
					// Only a list worth keeping: a failed or empty read is read again
					// on the next return rather than showing "Automatic" alone for minutes.
					if (catalog?.refreshState !== "error" && reported.length) readModels.mark(key, listed);
					show(id, listed);
				}, () => {
					if (!cancelled) show(id, switchModels(id, []));
				});
		}
		return () => { cancelled = true; abort.abort(); };
	}, [catalogProject, cfg, targets, requested, readModels, show]);

	// Never the running agent, even one listed before the chat moved to it while
	// the connection was away (and the list could not be read again).
	const offered = useMemo(() => agents?.filter((agent) => agent.id !== current), [agents, current]);
	return useMemo(() => offered?.length ? {
		agents: offered, models, allModels, fast, requestModels: requested ? undefined : requestModels,
	} : undefined, [offered, models, allModels, fast, requested]);
}

/** The machine a read belongs to, whichever of its routes it went over. */
function machineOf(cfg: ServerConfig): string {
	return cfg.hostId || `${cfg.host}:${cfg.httpPort}`;
}

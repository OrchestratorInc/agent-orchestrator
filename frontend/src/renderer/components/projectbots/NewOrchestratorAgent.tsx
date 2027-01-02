import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { agentModelsQueryOptions } from "../../hooks/useAgentModelsQuery";
import { useAgentReadinessQuery } from "../../hooks/useAgentReadinessQuery";
import { useChatPermissionModesQuery } from "../../hooks/useChatPermissionModes";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import type { OrchestratorAgentPick } from "../../hooks/useProjectBot";
import { useProviderConnections } from "../../hooks/useProviderConnections";
import { useSettings } from "../../hooks/useSettings";
import { AGENT_OPTIONS, agentLabel } from "../../lib/agent-options";
import { composerAgentChoices, listedAgentId, unknownAgentReadiness, type ComposerAgentChoice } from "../../lib/agent-select-options";
import { chatSwitchTargets } from "../../lib/agent-switch-targets";
import { cloudAgentInfos, SESSION_SIGN_IN_AGENT } from "../../lib/cloud-agents";
import { queryClient } from "../../lib/query-client";
import { selectCloudOrchestratorHarness } from "../../lib/cloud-orchestrator";
import { useUiStore } from "../../stores/ui-store";
import { switchEffort, type PendingAgentSwitch } from "../chat/AgentSwitchPicker";
import { AgentModelField } from "../settings/ProjectAgentRoleControls";
import { Button } from "../ui/button";

const NO_PICK: OrchestratorAgentPick = { harness: "", model: "", mode: "", effort: "" };

/** The agents a new orchestrator can run on where it is made, as the composer offers them; V2 orchestrators run in Chat. */
export function useOrchestratorAgentChoices({ cloud, hostId }: { cloud: boolean; hostId?: string }) {
	const { t } = useTranslation();
	const readiness = useAgentReadinessQuery(!cloud, hostId);
	const { settings, error: settingsError } = useSettings(cloud ? undefined : hostId, !cloud);
	const connections = useProviderConnections(cloud);
	const cloudChat = useCloudOffering(cloud).chatHarnesses;
	const localChoices = useMemo(() => {
		if (cloud) return [];
		const chatAgents = chatSwitchTargets(settings?.chatHarnesses);
		return composerAgentChoices({
			agents: readiness.data?.agents,
			cloud: false,
			hostId,
			chatAgents,
			fallbackAgents: AGENT_OPTIONS.map((agent) => unknownAgentReadiness(agent, agentLabel(agent))),
			reasons: { notInstalled: t("agentSwitch.notInstalled"), notSignedIn: t("agentSwitch.notSignedIn"), needsSetup: t("agentSelector.needsSetup"), cannotStart: t("agentSwitch.cannotStart") },
		}).filter((choice) => chatAgents.includes(choice.id));
	}, [cloud, hostId, readiness.data?.agents, settings?.chatHarnesses, t]);
	// A new orchestrator starts in the agent's default permission mode, which some agents cannot run Chat in.
	const checked = readiness.data ? localChoices.filter((choice) => !choice.unavailable).map((choice) => choice.id).join(",") : "";
	const permissionQuery = useChatPermissionModesQuery(hostId, checked || undefined);
	const permissionModes = permissionQuery.data;
	const choices = useMemo((): ComposerAgentChoice[] => {
		const reasons = { notInstalled: t("agentSwitch.notInstalled"), notSignedIn: t("agentSwitch.notSignedIn"), needsSetup: t("agentSelector.needsSetup"), cannotStart: t("agentSwitch.cannotStart") };
		if (cloud) {
			const agents = cloudAgentInfos(connections.data, undefined, { chatHarnesses: cloudChat }).filter((agent) => agent.id !== SESSION_SIGN_IN_AGENT && (!cloudChat.length || cloudChat.includes(agent.id)));
			const ready = composerAgentChoices({ agents, cloud: true, chatAgents: [], fallbackAgents: [], reasons });
			const toConnect = agents.filter((agent) => !ready.some((choice) => choice.id === agent.id)).map((agent) => ({ id: agent.id, label: agent.label, unavailable: t("agentSwitch.notConnected") }));
			return [...ready, ...toConnect];
		}
		return localChoices.map((choice) => {
			if (choice.unavailable || !permissionModes) return choice;
			if (permissionModes.unavailable.has(choice.id)) return { ...choice, unavailable: t("agentSwitch.chatUnavailable") };
			const modes = permissionModes.modes.get(choice.id);
			const starts = settings?.harnessDefaults?.[choice.id]?.permissions || "auto";
			return modes && !modes.includes(starts) ? { ...choice, unavailable: t("agentSwitch.orchestratorUnsupported") } : choice;
		});
	}, [cloud, cloudChat, connections.data, localChoices, permissionModes, settings?.harnessDefaults, t]);
	const loaded = cloud ? Boolean(connections.data) : Boolean(readiness.data) && (!checked || !permissionQuery.isPending) && Boolean(settings || settingsError);
	const failed = cloud ? connections.isError : readiness.isError;
	const loading = !loaded && !failed;
	const usable = (id: string | undefined) => Boolean(id && choices.some((choice) => choice.id === id && !choice.unavailable));
	const saved = cloud ? undefined : settings?.standaloneDefault;
	const preferred = cloud ? selectCloudOrchestratorHarness(connections.data ?? []) : listedAgentId(saved?.agent ?? "", readiness.data?.agents);
	const savedTuning = saved?.agent === preferred ? saved : undefined;
	const firstReady = choices.find((choice) => !choice.unavailable)?.id ?? "";
	const defaultPick: OrchestratorAgentPick = !loaded || !firstReady ? NO_PICK
		: usable(preferred) ? { harness: preferred as string, model: savedTuning?.model ?? "", mode: "", effort: savedTuning?.effort ?? "" }
		: { ...NO_PICK, harness: firstReady };
	return { choices, loading, defaultPick, usable };
}

/**
 * The New orchestrator pop-up's agent, model and effort, chosen in the composer's own picker beside
 * where it is made. Each place keeps its own pick; one it has not made yet is its default agent.
 */
export function useNewOrchestratorAgent({ cloud, hostId, cloudOrgId, disabled }: { cloud: boolean; hostId?: string; cloudOrgId?: string; disabled?: boolean }): {
	pick?: OrchestratorAgentPick;
	/** Its agents or its machine's default agent are still loading: what it would run on is not known yet. */
	pending: boolean;
	element: ReactNode;
} {
	const { t } = useTranslation();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const machine = cloud ? "cloud" : hostId ?? "local";
	const daemonHost = cloud ? undefined : hostId;
	const { choices, loading, defaultPick, usable } = useOrchestratorAgentChoices({ cloud, hostId: daemonHost });
	const [picks, setPicks] = useState<Record<string, OrchestratorAgentPick>>({});
	const chosen = picks[machine];
	const pick = chosen && usable(chosen.harness) ? chosen : defaultPick;
	const update = (patch: Partial<OrchestratorAgentPick>) => setPicks((now) => {
		const latest = now[machine];
		return { ...now, [machine]: { ...(latest && usable(latest.harness) ? latest : defaultPick), ...patch } };
	});
	const switchAgent = (next: PendingAgentSwitch | undefined) => {
		if (!next) return;
		const catalog = cloud ? undefined : queryClient.getQueryData(agentModelsQueryOptions(next.harness, "", daemonHost).queryKey);
		const modes = catalog?.selectionMode === "mode";
		setPicks((now) => ({ ...now, [machine]: { harness: next.harness, model: modes ? "" : next.model ?? "", mode: modes ? next.model ?? "" : "", effort: switchEffort(next) ?? "" } }));
	};

	let element: ReactNode = null;
	if (pick.harness) {
		element = (
			<div className="flex shrink-0 items-center" inert={disabled} data-new-orchestrator-agent={pick.harness}>
				<AgentModelField
					key={`${machine}:${pick.harness}`}
					role="orchestrator"
					variant="task"
					agentId={pick.harness}
					projectId=""
					hostId={daemonHost}
					cloudOrgId={cloud ? cloudOrgId : undefined}
					model={pick.model}
					mode={pick.mode}
					effort={pick.effort}
					onModelChange={(model) => update({ model })}
					onModeChange={(mode) => update({ mode })}
					onEffortChange={(effort) => update({ effort })}
					onValidityChange={() => undefined}
					agentSwitch={{ projectId: "", hostId: daemonHost, cloudOrgId: cloud ? cloudOrgId : undefined, harnessView: cloud ? "cloud" : "local", agents: choices, disabled, menuAlign: "end", onPendingChange: switchAgent }}
				/>
			</div>
		);
	} else if (!loading) {
		element = (
			<Button
				variant="secondary"
				size="sm"
				className="shrink-0"
				disabled={disabled}
				title={t(cloud ? "automations.cloud.noConnectedAgent" : "newTask.noReadyAgent")}
				onClick={() => openGlobalSettings("harness", { ...(daemonHost ? { hostId: daemonHost } : {}), harnessView: cloud ? "cloud" : "local", preserveProject: true })}
			>
				{t("createProject.openHarnessSettings")}
			</Button>
		);
	}
	return { pick: pick.harness ? pick : undefined, pending: loading, element };
}

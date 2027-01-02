import type { AgentCatalog, AgentModelCatalog, ProjectDetail } from "../api";
import { STANDALONE_PROJECT } from "../projectFilter";
import type { SpawnComposerOption } from "../spawn-composer-controls.types";
import { CLOUD_AGENT_LABELS, isAgentConnected, offeredCloudAgents } from "./agents";
import { cloudCatalogModels, cloudModelLabel } from "./modelCatalog";
import type { CloudChatModels, CloudProject, CloudProviderConnection } from "./types";

// The spawn sheet's machine picker offers Orchestrator Cloud beside the paired machines.
// With it selected, the sheet's agent, project and model pickers read these
// instead of a daemon's catalogs, in the shapes those pickers already take.

/**
 * Every agent Cloud offers (`chatHarnesses`, from `/me`), with the ones this account has connected marked usable.
 * Orchestrator Cloud knows exactly which credentials it holds, so the rest are
 * "unauthorized", never "unknown": the picker keeps unknown agents selectable
 * (a machine that could not check), which would offer agents that cannot run.
 */
export function cloudAgentCatalog(connections: readonly CloudProviderConnection[], chatHarnesses: readonly string[]): AgentCatalog {
	const supported = offeredCloudAgents(chatHarnesses).map((id) => ({ id, label: CLOUD_AGENT_LABELS[id] }));
	const withAuth = supported.map((agent) => ({ ...agent, authStatus: isAgentConnected(connections, agent.id) ? "authorized" as const : "unauthorized" as const }));
	return {
		supported,
		installed: withAuth,
		authorized: withAuth.filter((agent) => agent.authStatus === "authorized"),
	};
}

/** A cloud project's worker defaults, where the daemon's project detail keeps them. */
export function cloudProjectDetail(project: CloudProject): ProjectDetail {
	const worker = project.config?.worker;
	return {
		id: project.id,
		name: project.displayName,
		agent: worker?.agent,
		config: { worker: { agent: worker?.agent, agentConfig: { model: worker?.agentConfig?.model, effort: worker?.agentConfig?.effort } } },
	};
}

/** The models a new cloud task can pick for an agent. */
export function cloudModelCatalog(agentId: string, catalog: CloudChatModels, now: Date = new Date()): AgentModelCatalog {
	return {
		agentId,
		selectionMode: "catalog",
		allowCustom: false,
		// Each model's effort levels, so New task's effort control works as on a machine.
		models: cloudCatalogModels(catalog).map((model) => ({
			...(model.unavailableReason ? { unavailableReason: model.unavailableReason } : {}),
			id: model.id,
			// "Opus 5.5", not Claude's bare alias name "Opus", as the desktop names it.
			label: cloudModelLabel(agentId, model),
			isDefault: model.default,
			...(model.efforts?.length ? { efforts: model.efforts } : {}),
			...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
		})),
		source: catalog.source ?? "cloud",
		stale: false,
		fetchedAt: now.toISOString(),
	};
}

/** cloudModelCatalog for New task: the default row is the model Cloud starts a session on when none is sent. */
export function cloudNewTaskCatalog(agentId: string, catalog: CloudChatModels): AgentModelCatalog {
	const listed = cloudModelCatalog(agentId, catalog);
	const start = catalog.newSessionDefault;
	if (!start || !listed.models.some((model) => model.id === start.model && !model.unavailableReason)) return listed;
	return {
		...listed,
		cloudAppliesDefault: true,
		models: listed.models.map((model) => model.id === start.model
			? { ...model, isDefault: true, ...(start.reasoningEffort ? { defaultEffort: start.reasoningEffort } : {}) }
			: { ...model, isDefault: false }),
	};
}

/** Picker value for "create a cloud project", which leaves the sheet for the project form. */
export const NEW_CLOUD_PROJECT = "__new_cloud_project__";

/**
 * The spawn sheet's project menu on Cloud: its projects, then a standalone
 * agent where the control plane offers them (the same entry a machine's menu
 * ends with), then a new cloud project.
 */
export function cloudSpawnProjectOptions(projects: readonly SpawnComposerOption[], standaloneOffered: boolean, makesOrchestrators = false): SpawnComposerOption[] {
	return [
		...projects,
		...(standaloneOffered ? [{ id: STANDALONE_PROJECT, label: "Standalone agent", icon: "message-square-plus" as const, sectionBreakBefore: projects.length > 0 }] : []),
		{ id: NEW_CLOUD_PROJECT, ...(makesOrchestrators ? { label: "New orchestrator", icon: "plus" as const } : { label: "New cloud project", icon: "folder-plus" as const }), sectionBreakBefore: !standaloneOffered && projects.length > 0 },
	];
}

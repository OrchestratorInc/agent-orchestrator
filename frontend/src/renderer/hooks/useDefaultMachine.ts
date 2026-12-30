import { useSyncExternalStore } from "react";
import type { HostId } from "../lib/hosts";
import { hostsWithRepo } from "../lib/repo-hosts";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../lib/saved-remote-hosts";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { useOrchestratorMode } from "./useOrchestratorMode";
import { useRemoteWorkspaces, useWorkspaceQuery } from "./useWorkspaceQuery";

/** The host chosen for new chats: the project there to start in, or why it can't take this chat. */
export type DefaultMachine = { hostId: HostId; label: string } & (
	| { projectId: string; problem?: undefined }
	| { projectId?: undefined; problem: "connecting" | "offline" | "noProject" }
);

/**
 * The host chosen in Settings, as it stands for a new chat on this project.
 * Undefined when this computer is the choice, or the project already says where
 * it runs: a Cloud project, or a V2 orchestrator, which lives on one computer.
 */
export function useDefaultMachine(projectId: string, hostId?: HostId): DefaultMachine | undefined {
	const chosen = useUiStore((state) => state.defaultHost);
	const saved = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts).find((host) => host.hostId === chosen);
	const orchestrators = useOrchestratorMode() === "v2";
	const local = useWorkspaceQuery().data ?? [];
	const remote = useRemoteWorkspaces();
	if (!saved) return undefined;
	const machine = { hostId: chosen, label: saved.label };
	const scratchpad = projectId === STANDALONE_WORKSPACE_ID;
	const project = (hostId ? remote.data : local).find((workspace) => workspace.id === projectId && workspace.hostId === hostId);
	if (!scratchpad && (orchestrators || !project || project.kind === CLOUD_PROJECT_KIND)) return undefined;
	if (saved.status !== "connected") return { ...machine, problem: saved.status === "connecting" || saved.localNotReady ? "connecting" : "offline" };
	if (scratchpad) return { ...machine, projectId };
	const there = hostsWithRepo(local, remote.data, project).find((host) => host.hostId === chosen);
	if (there) return { ...machine, projectId: there.projectId };
	return { ...machine, problem: remote.loadedProjectHostIds.includes(chosen) ? "noProject" : "connecting" };
}

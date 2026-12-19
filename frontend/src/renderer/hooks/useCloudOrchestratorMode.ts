import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { CloudCpProject } from "../lib/cloud-cp/types";
import { useCloudCp } from "./useCloudCp";
import type { OrchestratorMode } from "./useOrchestratorMode";
import { cloudProjectsQueryKey, useCloudProjectsQuery } from "./useWorkspaceQuery";

/**
 * The Cloud projects that follow this person's switch to mode: those they made
 * that run the other one. Someone else's project keeps its creator's choice,
 * and a project without a mode is from a control plane that has none.
 */
export function cloudProjectsToSwitch(projects: readonly CloudCpProject[], userId: string, mode: OrchestratorMode): CloudCpProject[] {
	return projects.filter((project) =>
		Boolean(userId) && project.createdByUserId === userId && Boolean(project.orchestratorMode) && project.orchestratorMode !== mode);
}

/**
 * Switches the Cloud projects this person made between Orchestrator V1 and V2,
 * for everyone in them. Does nothing signed out of Orchestrator Cloud.
 */
export function useSwitchMyCloudProjects(): { switchMine: (mode: OrchestratorMode) => Promise<void>; failed: boolean } {
	const { client, ready } = useCloudCp();
	const projects = useCloudProjectsQuery();
	const queryClient = useQueryClient();
	const [failed, setFailed] = useState(false);
	// One switch at a time, each on a fresh list: a switch back made while the
	// first is still saving must be the one that lands.
	const last = useRef<Promise<void>>(Promise.resolve());
	const run = async (mode: OrchestratorMode) => {
		setFailed(false);
		if (!ready) return;
		try {
			const { data: listed = [], error } = await projects.refetch();
			if (error) throw error;
			if (!listed.some((project) => project.orchestratorMode)) return;
			const { user } = await client.me();
			const results = await Promise.allSettled(cloudProjectsToSwitch(listed, user.id, mode)
				.map((project) => client.setOrchestratorMode(project.orgId, project.id, mode)));
			setFailed(results.some((result) => result.status === "rejected"));
		} catch {
			setFailed(true);
		} finally {
			void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
		}
	};
	const switchMine = (mode: OrchestratorMode) => {
		last.current = last.current.then(() => run(mode));
		return last.current;
	};
	return { switchMine, failed };
}

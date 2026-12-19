import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { CloudCpProject } from "../lib/cloud-cp/types";
import { useUiStore } from "../stores/ui-store";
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
 * for everyone in them. Does nothing signed out of Orchestrator Cloud. It goes on
 * after Settings closes, so a failure shows as a toast.
 */
export function useSwitchMyCloudProjects(): (mode: OrchestratorMode) => void {
	const { t } = useTranslation();
	const { client, ready } = useCloudCp();
	const projects = useCloudProjectsQuery();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	return useMutation({
		// One switch at a time across every mount, each on a fresh list: a switch
		// back made while the first is still saving must be the one that lands.
		scope: { id: "cloud-orchestrator-mode" },
		networkMode: "always",
		mutationFn: async (mode: OrchestratorMode) => {
			if (!ready) return;
			const { data: listed = [], error } = await projects.refetch();
			if (error) throw error;
			if (!listed.some((project) => project.orchestratorMode)) return;
			const { user } = await client.me();
			const results = await Promise.allSettled(cloudProjectsToSwitch(listed, user.id, mode)
				.map((project) => client.setOrchestratorMode(project.orgId, project.id, mode)));
			const refused = results.find((result) => result.status === "rejected");
			if (refused) throw refused.reason;
		},
		onError: () => showGlobalToast(t("settings.orchestratorModeCloudFailed"), undefined, "error"),
		onSettled: () => void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey }),
	}).mutate;
}

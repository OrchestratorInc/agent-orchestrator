import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { CloudCpError } from "../lib/cloud-cp/errors";
import type { CloudCpProject } from "../lib/cloud-cp/types";
import { useUiStore } from "../stores/ui-store";
import { useCloudCp } from "./useCloudCp";
import type { OrchestratorMode } from "./useOrchestratorMode";
import { settingsQueryKey, type Settings } from "./useSettings";
import { cloudProjectsQueryKey, useCloudProjectsQuery } from "./useWorkspaceQuery";

function switchFailureText(error: unknown, fallback: string): string {
	return error instanceof CloudCpError && error.code === "chat_unsupported" ? error.message : fallback;
}

/** Every mode change waits for the one before it, so the latest choice is the one that lands. */
const MODE_SCOPE = { id: "cloud-orchestrator-mode" };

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
	const { client, ready, loading } = useCloudCp();
	const projects = useCloudProjectsQuery();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	return useMutation({
		// One switch at a time across every mount, each on a fresh list: a switch
		// back made while the first is still saving must be the one that lands.
		scope: MODE_SCOPE,
		networkMode: "always",
		mutationFn: async (mode: OrchestratorMode) => {
			// Signed out there is nothing to switch. While sign-in is still being read the
			// projects can't be listed yet: say so rather than drop the switch.
			if (!ready) {
				if (loading) throw new AoError("CLOUD_SIGNIN_LOADING", "Orchestrator Cloud sign-in is still loading");
				return;
			}
			const { data: listed = [], error } = await projects.refetch();
			if (error) throw error;
			if (!listed.some((project) => project.orchestratorMode)) return;
			const { user } = await client.me();
			const results = await Promise.allSettled(cloudProjectsToSwitch(listed, user.id, mode)
				.map((project) => client.setOrchestratorMode(project.orgId, project.id, mode)));
			const refused = results.find((result) => result.status === "rejected");
			if (refused) throw refused.reason;
		},
		onError: (error) => showGlobalToast(switchFailureText(error, t("settings.orchestratorModeCloudFailed")), undefined, "error"),
		onSettled: () => void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey }),
	}).mutate;
}

/**
 * Switches one Cloud project to V2 as its creator opens it there, for everyone
 * in it. It waits its turn behind a switch made in Settings and does nothing once
 * this desktop is back on V1. Anyone else's opening leaves it alone: their own
 * V2 only changes what they see. A switch says so, since it
 * changes the project for everyone in it. Any other failure shows as a toast,
 * and the next opening tries again.
 */
export function useSwitchOpenedCloudProjectToV2(): (orgId: string, projectId: string) => Promise<void> {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const { mutateAsync } = useMutation({
		scope: MODE_SCOPE,
		networkMode: "always",
		mutationFn: async ({ orgId, projectId }: { orgId: string; projectId: string }): Promise<boolean> => {
			if (queryClient.getQueryData<Settings>(settingsQueryKey)?.orchestratorMode !== "v2") return false;
			// Only its creator's opening switches it: an organization admin may switch
			// someone else's project too, but only by choosing to.
			const [{ user }, { project }] = await Promise.all([client.me(), client.getProject(orgId, projectId)]);
			if (cloudProjectsToSwitch([project], user.id, "v2").length === 0) return false;
			try {
				await client.setOrchestratorMode(orgId, projectId, "v2");
				return true;
			} catch (error) {
				if (error instanceof CloudCpError && error.code === "project_creator_required") return false;
				throw error;
			}
		},
		onSuccess: (switched) => {
			if (switched) showGlobalToast(t("projectBots.cloudSwitchedToV2"));
		},
		onError: (error) => showGlobalToast(switchFailureText(error, t("projectBots.cloudSwitchToV2Failed")), undefined, "error"),
		onSettled: () => void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey }),
	});
	return (orgId, projectId) => mutateAsync({ orgId, projectId }).then(() => undefined, () => undefined);
}

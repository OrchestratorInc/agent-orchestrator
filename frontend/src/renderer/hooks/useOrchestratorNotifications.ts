import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { apiClient } from "../lib/api-client";
import { cloudInboxUnavailable } from "../lib/cloud-notifications";
import { useCloudGate } from "./useCloudGate";
import { useNotificationPreferences } from "./useNotificationPreferences";
import { useOrchestratorMode } from "./useOrchestratorMode";
import { settingsQueryKey, useSettings, type Settings } from "./useSettings";

export type OrchestratorNotifications = { needsYou: boolean; routines: boolean };

/**
 * Which V2 orchestrator messages notify; undefined in V1 and on a daemon that
 * predates the setting. The daemon keeps the choice for this computer's
 * orchestrators and Orchestrator Cloud for the Cloud ones, so a change is saved
 * to both, this computer first; a control plane that predates the setting keeps
 * none. Signed in, the Cloud's switches are the person's latest choice on any
 * computer: they are the ones shown, and this computer's follow them.
 */
export function useOrchestratorNotifications() {
	const queryClient = useQueryClient();
	const { settings } = useSettings();
	const v2 = useOrchestratorMode() === "v2";
	const { cloudEnabled } = useCloudGate();
	const cloud = useNotificationPreferences(v2 && cloudEnabled, true);
	const local = settings?.orchestratorNotifications;
	const fromCloud = cloud.preferences?.orchestratorNeedsYou !== undefined
		? { needsYou: cloud.preferences.orchestratorNeedsYou, routines: Boolean(cloud.preferences.orchestratorRoutines) }
		: undefined;
	const shown: OrchestratorNotifications | undefined = local && (fromCloud ?? local);
	const mutation = useMutation({
		mutationFn: async (body: Partial<OrchestratorNotifications>) => {
			// Signed in or not decides where the switches are kept; the switches
			// wait for it, and a change made meanwhile fails rather than skip the Cloud.
			if (cloud.signingIn) throw new AoError("CLOUD_SIGN_IN_LOADING", "Orchestrator Cloud sign-in is still loading");
			// A Cloud answer still loading, or that failed, is asked for again: only an
			// answer says whether the Cloud keeps these switches. One that cannot be
			// read fails the save, so the two never differ without a word.
			const kept = cloud.preferences ?? (cloud.readable ? await cloud.refetch({ throwOnError: true }).then(({ data }) => data, (error: unknown) => {
				if (cloudInboxUnavailable(error)) return undefined;
				throw error;
			}) : undefined);
			// Both switches as shown, so one the Cloud had differently catches up.
			const { needsYou, routines } = { ...shown, ...body };
			const { data, error } = await apiClient.PATCH("/api/v1/settings/orchestrator-notifications", { body });
			if (error) throw error;
			// A refused Cloud save puts its switches back, and this computer's follow them.
			if (kept?.orchestratorNeedsYou !== undefined) {
				await cloud.save({
					...(needsYou !== undefined ? { orchestratorNeedsYou: needsYou } : {}),
					...(routines !== undefined ? { orchestratorRoutines: routines } : {}),
				});
			}
			return data;
		},
		onSuccess: (saved) => {
			// Shown from the answer, so a failed re-read cannot put the old value back.
			if (saved?.orchestratorNotifications) {
				queryClient.setQueryData<Settings>(settingsQueryKey, (current) => current && { ...current, orchestratorNotifications: saved.orchestratorNotifications });
			}
			void queryClient.invalidateQueries({ queryKey: settingsQueryKey });
		},
	});
	// This computer's switches catch up with a choice made on another one, once
	// nothing is saving: a save in flight shows its own value in both.
	const busy = mutation.isPending || cloud.saving;
	const caughtUp = useRef("");
	useEffect(() => {
		if (!v2 || busy || !local || !fromCloud) return;
		if (local.needsYou === fromCloud.needsYou && local.routines === fromCloud.routines) return;
		const key = `${fromCloud.needsYou}/${fromCloud.routines}`;
		if (caughtUp.current === key) return;
		caughtUp.current = key;
		void apiClient.PATCH("/api/v1/settings/orchestrator-notifications", { body: fromCloud }).then(({ data }) => {
			if (data?.orchestratorNotifications) {
				queryClient.setQueryData<Settings>(settingsQueryKey, (current) => current && { ...current, orchestratorNotifications: data.orchestratorNotifications });
			}
		});
	}, [v2, busy, local, fromCloud, queryClient]);
	return {
		notifications: v2 ? shown : undefined,
		update: (change: Partial<OrchestratorNotifications>) => mutation.mutate(change),
		saving: mutation.isPending || Boolean(cloud.signingIn),
		failed: mutation.isError,
	};
}

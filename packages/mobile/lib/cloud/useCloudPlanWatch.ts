import { useEffect } from "react";
import { AppState } from "react-native";
import { shouldPoll } from "../appStatePoll";
import type { CloudClient } from "./client";
import { FREE_HOUR_REFRESH_MS, loadCloudPlan } from "./planStore";

/**
 * While `watch` holds (a screen showing the free hour, or a session waiting on
 * it): reads the plan when it starts, once half a minute old, and every
 * minute after, so minutes used on another device show here.
 */
export function useCloudPlanWatch(client: CloudClient, orgId: string | undefined, watch: boolean): void {
	useEffect(() => {
		if (!watch || !orgId) return;
		void loadCloudPlan(client, orgId);
		const timer = setInterval(() => { if (shouldPoll(AppState.currentState)) void loadCloudPlan(client, orgId, { force: true }); }, FREE_HOUR_REFRESH_MS);
		return () => clearInterval(timer);
	}, [client, orgId, watch]);
}

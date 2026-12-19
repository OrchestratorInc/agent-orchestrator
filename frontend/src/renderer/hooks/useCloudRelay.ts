import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { CloudCpSession } from "../lib/cloud-cp/types";
import { cloudRelayUpdates, drainCloudRelay, movedSessionsToRelay, postCloudRelayUpdate, type CloudCopyState } from "../lib/cloud-relay";
import type { WorkspaceSummary } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { cloudSessionsQueryKey, workspaceQueryOptions } from "./useWorkspaceQuery";

/**
 * Relays between orchestrators here and their workers in Orchestrator Cloud on
 * polls the app already runs: the outbox drains on each `pollTick`, and Cloud
 * copies are read on each refresh of the Cloud sessions list.
 */
export function useCloudRelay(pollTick: number): void {
	const queryClient = useQueryClient();
	const { client, ready } = useCloudCp();
	const draining = useRef(false);
	useEffect(() => {
		if (!ready || pollTick === 0 || draining.current) return;
		draining.current = true;
		void drainCloudRelay(client)
			.catch(() => undefined)
			.finally(() => {
				draining.current = false;
			});
	}, [client, ready, pollTick]);

	const seen = useRef(new Map<string, CloudCopyState>());
	useEffect(() => {
		if (!ready) return;
		const look = () => {
			const moved = movedSessionsToRelay(queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryOptions.queryKey));
			const cloud = queryClient
				.getQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey })
				.flatMap(([, sessions]) => (Array.isArray(sessions) ? sessions : []));
			const { next, updates } = cloudRelayUpdates(seen.current, moved, cloud);
			seen.current = next;
			for (const update of updates) void postCloudRelayUpdate(update);
		};
		look();
		return queryClient.getQueryCache().subscribe((event) => {
			if (event.type === "updated" && event.action.type === "success" && event.query.queryKey[0] === cloudSessionsQueryKey[0]) look();
		});
	}, [queryClient, ready]);
}

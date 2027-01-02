import { apiErrorException } from "../lib/api-error-exception";
import {
	useIsMutating,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { mobileStatusQueryKey } from "../lib/mobile-status-key";
import { isMacPlatform } from "../lib/platform";

// With the desktop bridge, main forwards each change it reads for the menu bar
// (every 5 s), so the sidebar's own poll only backs that up.
const AWAKE_PUSH_BACKSTOP_MS = 60_000;

export type AwakeState = components["schemas"]["AwakeState"];
export type AwakeStart = components["schemas"]["StartAwakeRequest"];
export const awakeQueryKey = ["awake"] as const;

/**
 * Reads the Stay Awake status for `awakeQueryKey`. Pass it to every
 * `fetchQuery` on that key: a fetch without its own queryFn fails with
 * "Missing queryFn" once no mounted `useAwake` is observing the key, as when
 * picking the footer menu row closes the menu mid-start.
 */
export async function fetchAwakeState(): Promise<AwakeState> {
	const { data, error } = await apiClient.GET("/api/v1/awake");
	if (error) throw apiErrorException(error);
	if (!data) throw new Error("Stay Awake status is unavailable");
	return data;
}

type Action =
	| { kind: "start"; request: Partial<AwakeStart> }
	| { kind: "stop" | "resume" };

export function useAwake(enabled = true) {
	const cache = useQueryClient();
	// Only the real desktop bridge on macOS pushes (main reads the state for its menu
	// bar there); tests, the browser preview and other platforms keep polling.
	const pushed = window.ao?.awake?.pushes === true && isMacPlatform();
	useEffect(() => {
		if (!enabled || !pushed) return;
		return aoBridge.awake.onState((state) => {
			// A read already in flight started before this change: drop it, so its
			// older answer cannot replace the pushed one until the next backstop.
			void cache.cancelQueries({ queryKey: awakeQueryKey, exact: true }).then(() => cache.setQueryData(awakeQueryKey, state as AwakeState));
			// The menu bar's switch can change phone keep-awake too.
			void cache.invalidateQueries({ queryKey: mobileStatusQueryKey, exact: true });
		});
	}, [cache, enabled, pushed]);
	const query = useQuery<AwakeState>({
		queryKey: awakeQueryKey,
		enabled,
		queryFn: fetchAwakeState,
		// Back off while the endpoint is failing (Stay Awake disabled at startup,
		// daemon restarting) so every poll is not reported as a fresh API error.
		refetchInterval: enabled ? (q) => (q.state.status === "error" ? 60_000 : pushed ? AWAKE_PUSH_BACKSTOP_MS : 5_000) : false,
		retry: false,
	});
	const mutation = useMutation<AwakeState, Error, Action>({
		mutationKey: awakeQueryKey,
		mutationFn: async (action: Action) => {
			const result = await (async () => {
				switch (action.kind) {
					case "start":
						return apiClient.POST("/api/v1/awake/sessions", {
							body: {
								scope: "ao",
								mode: "indefinite",
								lidClosed: true,
								...action.request,
							},
						});
					case "stop":
						return apiClient.POST("/api/v1/awake/stop");
					case "resume":
						return apiClient.POST("/api/v1/awake/resume");
				}
			})();
			if (result.error) throw apiErrorException(result.error);
			if (!result.data) throw new Error("Stay Awake status is unavailable");
			return result.data;
		},
		onSuccess: (data) =>
			cache.setQueriesData({ queryKey: awakeQueryKey }, data),
		onSettled: () => {
			void cache.invalidateQueries({ queryKey: awakeQueryKey });
		},
	});
	const busy = useIsMutating({ mutationKey: awakeQueryKey }) > 0;
	return {
		state: query.data,
		loading: query.isLoading,
		queryError: query.error,
		error: mutation.error,
		busy,
		act: mutation.mutate,
		actAsync: mutation.mutateAsync,
	};
}

export function awakeCapability(state: AwakeState | undefined, id: string) {
	return state?.capabilities?.find((capability) => capability.id === id);
}

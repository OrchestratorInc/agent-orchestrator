import { useQuery } from "@tanstack/react-query";
import { checkOrchestratorState, type OrchestratorStatePlace } from "../lib/orchestrator-state";

export const orchestratorMoveCheckKey = ["move-orchestrator-check"] as const;

/** Whether the destination would take this orchestrator, asked before anything stops. key names both places. */
export function useOrchestratorMoveCheck(enabled: boolean, key: readonly (string | undefined)[], places: () => [from: OrchestratorStatePlace, to: OrchestratorStatePlace]) {
	const check = useQuery({
		queryKey: [...orchestratorMoveCheckKey, ...key],
		queryFn: () => checkOrchestratorState(...places()).then(() => true),
		enabled,
		retry: false,
		gcTime: 0,
	});
	return { loading: enabled && check.isPending, refusal: enabled ? check.error?.message : undefined };
}

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { usesPreviewWorkspaceData } from "../lib/preview-mode";
import type { WorkspaceSession } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudOrg } from "./useCloudOrg";
import { orchestratorChildrenQueryKey, type OrchestratorChildView } from "./useOrchestratorChildren";

/**
 * Row actions in the orchestrator inspector's Workers list: message a worker
 * and kill it, through the same control-plane routes `ao send` and `ao kill`
 * use. Browser preview has no control plane, so there they succeed locally.
 */
export function useWorkerActions(orchestrator: WorkspaceSession) {
	const queryClient = useQueryClient();
	const { client } = useCloudCp();
	const { org } = useCloudOrg();
	const orgId = orchestrator.cloud?.orgId ?? org?.id;
	const preview = usesPreviewWorkspaceData && orchestrator.cloud === undefined;

	const requireOrg = (): string => {
		if (!orgId) throw new AoError("WORKER_ACTION_NO_CLOUD_ORG", "No cloud organization for this orchestrator");
		return orgId;
	};

	const sendMessage = useMutation({
		mutationFn: async ({ worker, text }: { worker: OrchestratorChildView; text: string }) => {
			if (preview) return;
			await client.sendSessionMessage(requireOrg(), worker.id, { text });
		},
	});

	const kill = useMutation({
		mutationFn: async (worker: OrchestratorChildView) => {
			if (preview) return;
			await client.deleteSession(requireOrg(), worker.id);
		},
		onSettled: () => queryClient.invalidateQueries({ queryKey: orchestratorChildrenQueryKey }),
	});

	return { sendMessage, kill };
}

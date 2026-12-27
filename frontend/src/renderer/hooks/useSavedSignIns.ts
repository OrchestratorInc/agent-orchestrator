import { useQuery } from "@tanstack/react-query";
import { useCloudCp } from "./useCloudCp";

/** The sign-ins the person saved in a project. A control plane answers it also while the saved-sign-ins feature is off. */
export function useSavedSignIns(orgId: string, projectId: string, enabled = true) {
	const { client, ready, baseUrl, userId } = useCloudCp(enabled, { bindAccount: true });
	const queryKey = ["cloud-saved-sign-ins", baseUrl, userId, orgId, projectId];
	const list = useQuery({
		queryKey,
		enabled: enabled && ready,
		retry: false,
		queryFn: ({ signal }) => client.listSavedSignIns(orgId, projectId, { signal }),
	});
	return { client, ready, userId, queryKey, list };
}

/**
 * The Coder templates the picker offers for a new session
 * (GET /orgs/{orgId}/sandbox/coder/templates). Empty when the deployment does
 * not offer coder or the org is not entitled — the picker then shows only
 * "Default". Enabled only when the caller has already resolved that coder is the
 * active provider, and never for an org whose offering lacks coder (the control
 * plane answers 403 provider_forbidden there).
 */

import { useQuery } from "@tanstack/react-query";
import { isCloudCpBusy, isCoderGatewayRefusal } from "../lib/cloud-cp";
import type { CloudCpCoderTemplate } from "../lib/cloud-cp/types";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";

export interface UseCoderTemplatesResult {
	templates: CloudCpCoderTemplate[];
	isLoading: boolean;
	// True when the list could not be loaded — most often an unreachable Coder or a
	// bad API token, or an offering that could not be read. Callers that only drive
	// a dropdown can ignore it; the settings page uses it to show a "couldn't load"
	// state.
	isError: boolean;
	/** With isError: a gateway in front of the org's Coder turned the control plane away. */
	gatewayRefused?: boolean;
	/** With isError: the org's Coder is still answering earlier reads. */
	busy?: boolean;
}

export function useCoderTemplates(orgId: string | undefined, enabled: boolean): UseCoderTemplatesResult {
	const { client, ready, baseUrl } = useCloudCp();
	const { hasCoder, isError: offeringFailed } = useCloudOffering();
	const query = useQuery({
		queryKey: ["cloud-coder-templates", baseUrl, orgId],
		enabled: ready && enabled && hasCoder && Boolean(orgId),
		staleTime: 5 * 60_000,
		retry: 1,
		queryFn: async (): Promise<CloudCpCoderTemplate[]> => {
			const response = await client.listCoderTemplates(orgId as string);
			return response.templates ?? [];
		},
	});
	return {
		templates: query.data ?? [],
		isLoading: query.isLoading,
		isError: query.isError || (enabled && !hasCoder && offeringFailed),
		gatewayRefused: isCoderGatewayRefusal(query.error),
		busy: isCloudCpBusy(query.error),
	};
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CloudCpSeatAssignResult, CloudCpSeatList } from "../lib/cloud-cp/types";
import { aoBridge } from "../lib/bridge";
import { cloudBillingQueryKey } from "../lib/cloud-offering";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";

/** The offering feature a control plane that sells collaborator seats lists. */
export const SEATS_FEATURE = "seats";

export const cloudSeatsQueryKey = ["cloud-seats"] as const;

/**
 * A workspace's collaborator seats and requests, for its owners and admins:
 * read only where the control plane sells seats and the person manages
 * billing. Giving a seat may open Stripe's page for the first one.
 */
export function useCloudSeats(orgId: string | undefined, options: { onCheckoutOpened?: () => void } = {}) {
	const { client, ready, baseUrl } = useCloudCp();
	const offering = useCloudOffering(true, orgId);
	const queryClient = useQueryClient();
	// canManageBilling is the person's role in the selected workspace: another workspace's seats are not theirs to manage here.
	const enabled = ready && Boolean(orgId) && offering.org?.id === orgId && offering.features.includes(SEATS_FEATURE) &&
		offering.canManageBilling;
	const key = [...cloudSeatsQueryKey, baseUrl, orgId ?? ""] as const;
	const list = useQuery<CloudCpSeatList>({
		queryKey: key,
		enabled,
		queryFn: ({ signal }) => client.listBillingSeats(orgId!, { signal }),
		staleTime: 15_000,
	});
	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: cloudSeatsQueryKey });
		void queryClient.invalidateQueries({ queryKey: cloudBillingQueryKey });
	};
	const assign = useMutation({
		mutationFn: (target: { userId?: string; email?: string }) => client.assignBillingSeat(orgId!, target),
		onSuccess: async (result: CloudCpSeatAssignResult) => {
			if (result.checkoutUrl) {
				await aoBridge.app.openExternal(result.checkoutUrl);
				options.onCheckoutOpened?.();
			}
		},
		onSettled: refresh,
	});
	const release = useMutation({
		mutationFn: (seatId: string) => client.releaseBillingSeat(orgId!, seatId),
		onSettled: refresh,
	});
	const setQuantity = useMutation({
		mutationFn: (quantity: number) => client.setBillingSeatQuantity(orgId!, quantity),
		onSettled: refresh,
	});
	return { enabled, list, assign, release, setQuantity };
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CloudCpSeatAssignInput, CloudCpSeatAssignResult, CloudCpSeatList } from "../lib/cloud-cp/types";
import { aoBridge } from "../lib/bridge";
import { cloudBillingQueryKey } from "../lib/cloud-offering";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";

/** The offering feature a control plane that sells collaborator seats lists. */
export const SEATS_FEATURE = "seats";

export const cloudSeatsQueryKey = ["cloud-seats"] as const;

/** How often the seat list is re-read while a seat waits for its Checkout payment. */
const PENDING_PAYMENT_POLL_MS = 5_000;

/**
 * A workspace's collaborator seats and requests, for its owners and admins:
 * read only where the control plane sells seats and the person manages
 * billing. Giving a seat may open Stripe's page for the first one.
 */
export function useCloudSeats(orgId: string | undefined, options: { onCheckoutOpened?: () => void } = {}) {
	const { client, ready, baseUrl } = useCloudCp();
	const offering = useCloudOffering(true, orgId);
	const queryClient = useQueryClient();
	const featureOn = ready && Boolean(orgId) && offering.org?.id === orgId && offering.features.includes(SEATS_FEATURE);
	// canManageBilling is the person's role in the selected workspace: another workspace's seats are not theirs to manage here.
	const enabled = featureOn && offering.canManageBilling;
	const key = [...cloudSeatsQueryKey, baseUrl, orgId ?? ""] as const;
	const list = useQuery<CloudCpSeatList>({
		queryKey: key,
		enabled,
		queryFn: ({ signal }) => client.listBillingSeats(orgId!, { signal }),
		staleTime: 15_000,
		refetchInterval: (query) =>
			query.state.data?.items.some((seat) => seat.status === "pending_payment") ? PENDING_PAYMENT_POLL_MS : false,
	});
	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: cloudSeatsQueryKey });
		void queryClient.invalidateQueries({ queryKey: cloudBillingQueryKey });
	};
	const managed = () => {
		if (!enabled) throw new AoError("SEATS_NOT_MANAGEABLE", "Collaborator seats are not available to manage here.");
	};
	const assign = useMutation({
		mutationFn: (input: CloudCpSeatAssignInput) => {
			managed();
			return client.assignBillingSeat(orgId!, input);
		},
		onSuccess: async (result: CloudCpSeatAssignResult) => {
			if (result.checkoutUrl) {
				await aoBridge.app.openExternal(result.checkoutUrl);
				options.onCheckoutOpened?.();
			}
		},
		onSettled: refresh,
	});
	const release = useMutation({
		mutationFn: (seatId: string) => {
			managed();
			return client.releaseBillingSeat(orgId!, seatId);
		},
		onSettled: refresh,
	});
	const setQuantity = useMutation({
		mutationFn: (quantity: number) => {
			managed();
			return client.setBillingSeatQuantity(orgId!, quantity);
		},
		onSettled: refresh,
	});
	return { featureOn, enabled, list, assign, release, setQuantity };
}

export type CloudSeats = ReturnType<typeof useCloudSeats>;

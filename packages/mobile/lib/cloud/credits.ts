import { useCallback, useEffect, useRef, useState } from "react";
import { haptics } from "../haptics";
import type { CloudClient } from "./client";
import { cloudErrorMessage, isCloudError } from "./errors";
import { invalidateCloudPlan, loadCloudPlan, setCloudPlanCreditOverflow } from "./planStore";

/**
 * Turns running on credits past the plan's usage limits on or off for the
 * organization (owners and admins; the control plane refuses anyone else).
 * The plan shows the change at once and is read again to confirm it, so New
 * task, the plan sheet and Settings all follow. A control plane that stopped
 * metering credits (404 CREDITS_DISABLED) has the plan read again too, so
 * the credits rows go away.
 */
export async function setCreditOverflow(client: CloudClient, orgId: string, enabled: boolean): Promise<void> {
	try {
		await client.setCreditOverflow(orgId, enabled);
	} catch (cause) {
		if (isCloudError(cause, "CREDITS_DISABLED")) invalidateCloudPlan();
		throw cause;
	}
	setCloudPlanCreditOverflow(orgId, enabled);
	void loadCloudPlan(client, orgId).catch(() => {});
}

/** `setCreditOverflow` for a screen: whether it is under way, and why it last failed. */
export function useCreditOverflow(client: CloudClient, orgId: string | undefined) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);
	// An error belongs to the organization it was asked for.
	useEffect(() => { setError(null); }, [orgId]);

	const set = useCallback(async (enabled: boolean): Promise<boolean> => {
		if (!orgId) return false;
		setPending(true);
		setError(null);
		try {
			await setCreditOverflow(client, orgId, enabled);
			haptics.success();
			return true;
		} catch (cause) {
			haptics.error();
			if (mounted.current) setError(cloudErrorMessage(cause));
			return false;
		} finally {
			if (mounted.current) setPending(false);
		}
	}, [client, orgId]);

	return { set, pending, error };
}

/**
 * Wakes a session again once its organization starts running on credits,
 * while its last wake was refused for the plan's usage limit: credits turned
 * on from the session's banner, the plan sheet over it or Settings resume it
 * without another tap. Only the change counts, so a refusal that stands with
 * credits already on is not retried in a loop.
 */
export function useWakeOnCredits(onCredits: boolean, limitRefused: boolean, retry: () => void): void {
	const was = useRef(onCredits);
	useEffect(() => {
		const turnedOn = onCredits && !was.current;
		was.current = onCredits;
		if (turnedOn && limitRefused) retry();
	}, [limitRefused, onCredits, retry]);
}

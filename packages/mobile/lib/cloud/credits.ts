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
	let saved: { enabled?: unknown } | undefined;
	try {
		saved = await client.setCreditOverflow(orgId, enabled);
	} catch (cause) {
		if (isCloudError(cause, "CREDITS_DISABLED")) invalidateCloudPlan();
		throw cause;
	}
	// The setting as stored, which a change from another device made at the
	// same moment can make differ from the one asked for.
	setCloudPlanCreditOverflow(orgId, typeof saved?.enabled === "boolean" ? saved.enabled : enabled);
	void loadCloudPlan(client, orgId).catch(() => {});
}

/**
 * `setCreditOverflow` for a screen: whether it is under way, and why it last
 * failed. A request that ends after the screen closed or moved to another
 * organization changes nothing here and reports false, so its caller doesn't
 * act (close a sheet, show an error) for a screen that moved on.
 */
export function useCreditOverflow(client: CloudClient, orgId: string | undefined) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const mounted = useRef(true);
	const shownOrg = useRef(orgId);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);
	// An error, and a request under way, belong to the organization they were asked for.
	useEffect(() => {
		shownOrg.current = orgId;
		setError(null);
		setPending(false);
	}, [orgId]);

	const set = useCallback(async (enabled: boolean): Promise<boolean> => {
		if (!orgId) return false;
		const current = () => mounted.current && shownOrg.current === orgId;
		// A change confirmed for an organization the screen already left still
		// runs, but shows nothing here.
		if (current()) {
			setPending(true);
			setError(null);
		}
		try {
			await setCreditOverflow(client, orgId, enabled);
			if (!current()) return false;
			haptics.success();
			return true;
		} catch (cause) {
			if (current()) {
				haptics.error();
				setError(cloudErrorMessage(cause));
			}
			return false;
		} finally {
			if (current()) setPending(false);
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

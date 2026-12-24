import { useCallback, useEffect, useRef, useState } from "react";
import { haptics } from "../haptics";
import type { CloudClient } from "./client";
import { cloudErrorMessage, isCloudError } from "./errors";
import { invalidateCloudPlan, loadCloudPlan, setCloudPlanCreditOverflow } from "./planStore";

/**
 * Turns running on credits past the plan's usage limits on or off for the
 * organization (owners and admins; the control plane refuses anyone else).
 * Resolves to the setting as stored. The plan shows it at once and is read
 * again to confirm it, so New task, the plan sheet and Settings all follow. A control plane that stopped
 * metering credits (404 CREDITS_DISABLED) has the plan read again too, so
 * the credits rows go away.
 */
// The latest change asked for, by organization, so an answer that arrives
// after a newer change's never puts the older setting back in the plan.
const changes = new Map<string, number>();

export async function setCreditOverflow(client: CloudClient, orgId: string, enabled: boolean): Promise<boolean> {
	const change = (changes.get(orgId) ?? 0) + 1;
	changes.set(orgId, change);
	let saved: { enabled?: unknown } | undefined;
	try {
		saved = await client.setCreditOverflow(orgId, enabled);
	} catch (cause) {
		if (isCloudError(cause, "CREDITS_DISABLED")) invalidateCloudPlan();
		throw cause;
	}
	// The setting as stored, which a change from another device made at the
	// same moment can make differ from the one asked for.
	const stored = typeof saved?.enabled === "boolean" ? saved.enabled : enabled;
	// A newer change was asked for meanwhile: which one Cloud kept is for a
	// fresh read of the plan to say, not this answer.
	if (changes.get(orgId) !== change) {
		invalidateCloudPlan();
		return stored;
	}
	setCloudPlanCreditOverflow(orgId, stored);
	void loadCloudPlan(client, orgId).catch(() => {});
	return stored;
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
	// The latest request, bumped by every request and organization change:
	// only it changes what the screen shows (A, then B, then A again).
	const latest = useRef(0);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);
	// An error, and a request under way, belong to the organization they were asked for.
	useEffect(() => {
		shownOrg.current = orgId;
		latest.current++;
		setError(null);
		setPending(false);
	}, [orgId]);

	const set = useCallback(async (enabled: boolean): Promise<boolean> => {
		if (!orgId) return false;
		// A change confirmed for an organization the screen already left still
		// runs, but shows nothing here.
		if (!mounted.current || shownOrg.current !== orgId) {
			void setCreditOverflow(client, orgId, enabled).catch(() => {});
			return false;
		}
		const request = ++latest.current;
		const current = () => mounted.current && latest.current === request;
		setPending(true);
		setError(null);
		try {
			const stored = await setCreditOverflow(client, orgId, enabled);
			if (!current()) return false;
			// Another device changed it at the same moment, the other way.
			if (stored !== enabled) {
				haptics.error();
				setError(stored ? "Credits are still on. Try again." : "Credits are still off. Try again.");
				return false;
			}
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

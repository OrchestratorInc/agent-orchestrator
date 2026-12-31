import { useEffect } from "react";
import { useUiStore } from "../stores/ui-store";
import { useCloudSession } from "./cloud-session";
import { noteUpgradeSource, type CloudUpgradeSource } from "./cloud-telemetry";

/** How long after a sign-in starts from Upgrade its completion still returns there. */
const UPGRADE_SIGN_IN_TTL_MS = 15 * 60_000;
let upgradeSignInAt = 0;

/**
 * Opens Settings on Plans (Upgrade) and notes where the visit came from, so
 * cloud_upgrade_viewed records its real entry instead of "settings".
 */
export function openCloudUpgrade(source: CloudUpgradeSource, now = Date.now()): void {
	noteUpgradeSource(source, now);
	useUiStore.getState().openGlobalSettings("billing");
}

/** Notes that a sign-in was started from Upgrade, so finishing it returns there. */
export function noteUpgradeSignIn(now = Date.now()): void {
	upgradeSignInAt = now;
}

/** Whether a sign-in started from Upgrade is still awaited; used up once read. */
export function takeUpgradeSignIn(now = Date.now()): boolean {
	const pending = upgradeSignInAt > 0 && now - upgradeSignInAt < UPGRADE_SIGN_IN_TTL_MS;
	upgradeSignInAt = 0;
	return pending;
}

/** Reopens Upgrade once a sign-in started there completes, so checkout can go on. */
export function useReturnToUpgradeAfterSignIn(): void {
	const { status } = useCloudSession();
	useEffect(() => {
		if (status === "authenticated" && takeUpgradeSignIn()) useUiStore.getState().openGlobalSettings("billing");
	}, [status]);
}

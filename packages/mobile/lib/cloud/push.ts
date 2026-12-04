import * as Device from "expo-device";
import { Platform } from "react-native";
import { getInstallId } from "../installId";
import { loadNotificationPreferences, notificationPreferences } from "../notificationPreferences";
import { expoPushToken } from "../push";
import type { CloudClient } from "./client";
import { CloudError } from "./errors";
import { CLOUD_HOST_ID } from "./mapping";

export type CloudPushResult = { ok: true } | { ok: false; reason: "unavailable" | "unsupported-server" | "failed" | "muted" };

/**
 * Hand this phone's Expo push token to Orchestrator Cloud, so the control plane can
 * deliver its notifications (needs input, PR opened, finished) while the app
 * is closed. Keyed by install id, so a re-registration replaces the token in
 * place. A control plane that predates push devices answers 404; that is not
 * an error the person can act on, so it is reported and otherwise ignored.
 */
export async function registerCloudPush(client: Pick<CloudClient, "putPushDevice" | "deletePushDevice">, { ask, cancelled, sending }: {
	ask: boolean;
	/** Signing out: a token that arrives now is not sent. */
	cancelled?: () => boolean;
	/** Called as the registration goes to the control plane, past the point `cancelled` can stop it. */
	sending?: () => void;
}): Promise<CloudPushResult> {
	// Orchestrator Cloud muted in the phone's settings: the control plane sends
	// every notification it has for a registered phone, so the phone is removed.
	await loadNotificationPreferences();
	if (notificationPreferences().mutedHosts.includes(CLOUD_HOST_ID)) {
		if (cancelled?.()) return { ok: false, reason: "unavailable" };
		sending?.();
		await unregisterCloudPush(client);
		return { ok: false, reason: "muted" };
	}
	const token = await expoPushToken({ ask });
	if (!token) return { ok: false, reason: "unavailable" };
	// Signing out while the token was on its way: registering now would undo it.
	if (cancelled?.()) return { ok: false, reason: "unavailable" };
	try {
		const installId = await getInstallId();
		// Signing out while the install id was on its way: the same.
		if (cancelled?.()) return { ok: false, reason: "unavailable" };
		sending?.();
		await client.putPushDevice(installId, { token, platform: Platform.OS, deviceName: Device.deviceName ?? undefined });
		return { ok: true };
	} catch (error) {
		if (error instanceof CloudError && (error.status === 404 || error.status === 405)) return { ok: false, reason: "unsupported-server" };
		return { ok: false, reason: "failed" };
	}
}

/**
 * Stop Orchestrator Cloud pushing to this phone. Runs before sign-out, while
 * the token still works, and reports whether it did: the Expo token stays
 * valid after sign-out, so a removal that failed leaves the account's
 * notifications coming until the phone signs in again (which moves the token
 * to that account). A control plane without push devices has nothing to remove.
 */
export async function unregisterCloudPush(client: Pick<CloudClient, "deletePushDevice">): Promise<boolean> {
	try {
		await client.deletePushDevice(await getInstallId());
		return true;
	} catch (error) {
		return error instanceof CloudError && (error.status === 404 || error.status === 405);
	}
}

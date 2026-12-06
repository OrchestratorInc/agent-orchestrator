import { useEffect } from "react";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { startAttentionReporter, withAttentionDeadline, type AttentionNotifications, type AttentionTarget } from "../lib/desktop-attention-reporter";
import { baseUrlForHost, clientForHost, connectedHosts, subscribeConnectedHosts } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";
import {
	isSourceAllowed,
	remoteNotificationSource,
	type NotificationPreferences,
	type NotificationSource,
} from "../lib/notification-preferences";
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";

const path = "/api/v1/attention/{clientId}" as const;

type AttentionClient = Pick<typeof apiClient, "PUT" | "DELETE">;

/**
 * What this desktop shows of one daemon's notifications, from Settings ›
 * Notifications: nothing while notifications are off or that machine is muted,
 * otherwise all but the muted kinds. Until the settings have loaded it claims
 * nothing, so a phone push is never held back for a notification muted here.
 */
export function attentionNotifications(
	preferences: NotificationPreferences & { loaded: boolean },
	source: NotificationSource,
): AttentionNotifications {
	if (!preferences.loaded || !isSourceAllowed(preferences, source)) return { enabled: false, mutedKinds: [] };
	return { enabled: true, mutedKinds: [...preferences.filters.mutedKinds] };
}

function subscribeNotificationPreferences(listener: () => void): () => void {
	return useNotificationPreferencesStore.subscribe((state, previous) => {
		if (state.loaded !== previous.loaded || state.enabled !== previous.enabled || state.filters !== previous.filters) listener();
	});
}

function targetFor(clientId: string, key: string, source: NotificationSource, client: () => AttentionClient): AttentionTarget {
	const params = { path: { clientId } };
	return {
		key,
		notifications: () => attentionNotifications(useNotificationPreferencesStore.getState(), source),
		report: async (body) => (await withAttentionDeadline((signal) => client().PUT(path, { params, body, signal }))).response.status,
		forget: () => withAttentionDeadline((signal) => client().DELETE(path, { params, signal })),
	};
}

function attentionTargets(clientId: string): AttentionTarget[] {
	const targets = [targetFor(clientId, "local", "local", () => apiClient)];
	for (const hostId of connectedHosts()) {
		targets.push(targetFor(
			clientId,
			`${hostId}|${baseUrlForHost(hostId) ?? ""}`,
			remoteNotificationSource(hostId as HostId),
			() => clientForHost(hostId as HostId),
		));
	}
	return targets;
}

/**
 * Reports whether the person is using this desktop to this computer's daemon
 * and to every connected remote host, with what it shows of each one's
 * notifications; each holds back those phone pushes meanwhile.
 */
export function useDesktopAttentionReporter(): void {
	useEffect(() => {
		// Each reporter holds its own lease, so a stopped one's DELETE can never
		// end the lease of the one that replaced it (a remount, a reload).
		const clientId = crypto.randomUUID();
		const stop = startAttentionReporter({
			getAttended: () => aoBridge.attention.get(),
			onAttendedChange: (listener) => aoBridge.attention.onChange(listener),
			targets: () => attentionTargets(clientId),
			onTargetsChange: subscribeConnectedHosts,
			onNotificationsChange: subscribeNotificationPreferences,
		});
		window.addEventListener("pagehide", stop);
		return () => {
			window.removeEventListener("pagehide", stop);
			stop();
		};
	}, []);
}

import { useEffect } from "react";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { ASIDE_REPLY, MENTIONED, ORCHESTRATOR_MESSAGE } from "../lib/cloud-notifications";
import {
	startAttentionReporter,
	withAttentionDeadline,
	type AttentionNotifications,
	type AttentionReporterDeps,
	type AttentionTarget,
} from "../lib/desktop-attention-reporter";
import { baseUrlForHost, clientForHost, connectedHosts, subscribeConnectedHosts } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";
import {
	isNotificationAllowed,
	isSourceAllowed,
	NOTIFICATION_KINDS,
	remoteNotificationSource,
	withRevampKinds,
	type NotificationPreferences,
	type NotificationSource,
} from "../lib/notification-preferences";
import { notificationsRevampEnabled } from "../lib/notifications-revamp";
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";
import { useUiStore } from "../stores/ui-store";
import { useCloudCp } from "./useCloudCp";
import { useCloudInboxSupport } from "./useCloudNotifications";
import { useMentionsOffered } from "./useMentionsOffered";

const path = "/api/v1/attention/{clientId}" as const;

type AttentionClient = Pick<typeof apiClient, "PUT" | "DELETE">;

/**
 * What this desktop shows of one daemon's notifications, from Settings ›
 * Notifications: nothing while notifications are off or that machine is muted,
 * otherwise all but the muted kinds, and the revamp's kinds while it is off.
 * Until the settings have loaded it claims nothing, so a phone push is never
 * held back for a notification muted here.
 */
export function attentionNotifications(
	preferences: NotificationPreferences & { loaded: boolean },
	source: NotificationSource,
	revamp: boolean,
): AttentionNotifications {
	if (!preferences.loaded || !isSourceAllowed(preferences, source)) return { enabled: false, mutedKinds: [] };
	return { enabled: true, mutedKinds: [...withRevampKinds(preferences, revamp).filters.mutedKinds] };
}

export function cloudTypesShown(
	preferences: NotificationPreferences & { loaded: boolean },
	revamp: boolean,
	mentions: boolean,
): string[] {
	if (!preferences.loaded) return [];
	const effective = withRevampKinds(preferences, revamp);
	const types = [...NOTIFICATION_KINDS.flatMap((kind) => [...kind.types]), ORCHESTRATOR_MESSAGE, ...(mentions ? [MENTIONED, ASIDE_REPLY] : [])];
	return types.filter((type) => isNotificationAllowed(effective, type, "cloud"));
}

function subscribeNotificationPreferences(listener: () => void): () => void {
	const offPreferences = useNotificationPreferencesStore.subscribe((state, previous) => {
		if (state.loaded !== previous.loaded || state.enabled !== previous.enabled || state.filters !== previous.filters) listener();
	});
	const offRevamp = useUiStore.subscribe((state, previous) => {
		if (notificationsRevampEnabled(state) !== notificationsRevampEnabled(previous)) listener();
	});
	return () => {
		offPreferences();
		offRevamp();
	};
}

function targetFor(clientId: string, key: string, source: NotificationSource, client: () => AttentionClient): AttentionTarget {
	const params = { path: { clientId } };
	return {
		key,
		notifications: () => attentionNotifications(useNotificationPreferencesStore.getState(), source, notificationsRevampEnabled(useUiStore.getState())),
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

function reportWhileMounted(deps: Pick<AttentionReporterDeps, "targets" | "onTargetsChange">): () => void {
	const stop = startAttentionReporter({
		getAttention: () => aoBridge.attention.get(),
		onAttentionChange: (listener) => aoBridge.attention.onChange(listener),
		onNotificationsChange: subscribeNotificationPreferences,
		...deps,
	});
	window.addEventListener("pagehide", stop);
	return () => {
		window.removeEventListener("pagehide", stop);
		stop();
	};
}

/**
 * Reports whether the person is at this computer to this computer's daemon,
 * every connected remote host and AO Cloud, with what it shows of each one's
 * notifications; each holds back those phone pushes meanwhile.
 */
export function useDesktopAttentionReporter(): void {
	const { client, ready, baseUrl } = useCloudCp(true, { bindAccount: true });
	const inbox = useCloudInboxSupport(baseUrl.replace(/\/+$/, "")) === "supported";
	const mentions = useMentionsOffered(ready);
	useEffect(() => {
		if (!ready || !inbox) return;
		const hold = (types: string[]) =>
			withAttentionDeadline((signal) => client.holdMyPushes(types, { signal })).then(
				() => 204,
				(error: unknown) => (error instanceof CloudCpError ? error.status : undefined),
			);
		const shown = () => cloudTypesShown(useNotificationPreferencesStore.getState(), notificationsRevampEnabled(useUiStore.getState()), mentions);
		return reportWhileMounted({
			targets: () => [{ key: "cloud", report: ({ atComputer }) => hold(atComputer ? shown() : []), forget: () => hold([]) }],
			onTargetsChange: () => () => undefined,
		});
	}, [client, ready, inbox, mentions]);
	useEffect(() => {
		// Each reporter holds its own lease, so a stopped one's DELETE can never
		// end the lease of the one that replaced it (a remount, a reload).
		const clientId = crypto.randomUUID();
		return reportWhileMounted({ targets: () => attentionTargets(clientId), onTargetsChange: subscribeConnectedHosts });
	}, []);
}

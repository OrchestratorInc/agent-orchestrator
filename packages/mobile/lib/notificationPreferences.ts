import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSyncExternalStore } from "react";

// What this phone wants pushed: the kinds and the machines (Orchestrator Cloud
// among them) it has muted. These are the phone's own settings, kept apart
// from a desktop's Settings › Notifications by design, with the same kind ids
// (packages/shared/notifications/kinds.ts). Each machine is told its part when
// the phone registers for its pushes, and drops what is muted before sending,
// since a push cannot be held back once it reaches the phone.
//
// It belongs to the phone, not to an account, like the theme. Nothing here is
// a secret, so AsyncStorage (plaintext app sandbox) is right.

export const NOTIFICATION_PREFERENCES_KEY = "ao.notificationPreferences";

export type NotificationPreferences = {
	readonly mutedKinds: readonly string[];
	/** Host ids of muted machines; Orchestrator Cloud's is CLOUD_HOST_ID. */
	readonly mutedHosts: readonly string[];
};

/** What one machine is told: the body's `notifications` on POST /push/devices. */
export type PushNotificationsChoice = { enabled: boolean; mutedKinds: string[] };

const NOTHING_MUTED: NotificationPreferences = Object.freeze({ mutedKinds: [], mutedHosts: [] });

let preferences: NotificationPreferences = NOTHING_MUTED;
let loaded = false;
let pendingLoad: Promise<void> | undefined;
// Set by the first change, so a read that finishes later cannot undo it.
let changedSinceLoad = false;
const listeners = new Set<() => void>();

const strings = (value: unknown): string[] | null =>
	Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;

/** Anything unreadable (corrupt, or another build's shape) reads as nothing muted. */
export function parseNotificationPreferences(raw: string | null): NotificationPreferences {
	if (!raw) return NOTHING_MUTED;
	try {
		const value = JSON.parse(raw) as { mutedKinds?: unknown; mutedHosts?: unknown } | null;
		const mutedKinds = strings(value?.mutedKinds);
		const mutedHosts = strings(value?.mutedHosts);
		if (!mutedKinds || !mutedHosts) return NOTHING_MUTED;
		return Object.freeze({ mutedKinds, mutedHosts });
	} catch {
		return NOTHING_MUTED;
	}
}

/** Reads the saved choice once. Never throws: a failed read leaves nothing muted. */
export function loadNotificationPreferences(): Promise<void> {
	if (loaded) return Promise.resolve();
	pendingLoad ??= (async () => {
		let saved = NOTHING_MUTED;
		try {
			saved = parseNotificationPreferences(await AsyncStorage.getItem(NOTIFICATION_PREFERENCES_KEY));
		} catch {
			// Nothing muted.
		}
		loaded = true;
		if (changedSinceLoad || saved === preferences) return;
		preferences = saved;
		listeners.forEach((listener) => listener());
	})();
	return pendingLoad;
}

export function notificationPreferences(): NotificationPreferences {
	return preferences;
}

export function subscribeNotificationPreferences(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function useNotificationPreferences(): NotificationPreferences {
	return useSyncExternalStore(subscribeNotificationPreferences, notificationPreferences);
}

function toggled(list: readonly string[], value: string, include: boolean): string[] {
	const without = list.filter((item) => item !== value);
	return include ? [...without, value] : without;
}

function save(next: NotificationPreferences): void {
	changedSinceLoad = true;
	preferences = Object.freeze(next);
	listeners.forEach((listener) => listener());
	AsyncStorage.setItem(NOTIFICATION_PREFERENCES_KEY, JSON.stringify(next)).catch(() => {
		/* a lost save only means the switch resets next launch */
	});
}

export function setKindMuted(kind: string, muted: boolean): void {
	if (preferences.mutedKinds.includes(kind) === muted) return;
	save({ ...preferences, mutedKinds: toggled(preferences.mutedKinds, kind, muted) });
}

export function setHostMuted(hostId: string, muted: boolean): void {
	if (preferences.mutedHosts.includes(hostId) === muted) return;
	save({ ...preferences, mutedHosts: toggled(preferences.mutedHosts, hostId, muted) });
}

/** What the machine with this host id is told to push to this phone. */
export function pushNotificationsFor(prefs: NotificationPreferences, hostId: string | undefined): PushNotificationsChoice {
	if (hostId && prefs.mutedHosts.includes(hostId)) return { enabled: false, mutedKinds: [] };
	return { enabled: true, mutedKinds: [...prefs.mutedKinds] };
}

/** Test seam: forget the in-memory state. */
export function resetNotificationPreferencesForTests(): void {
	preferences = NOTHING_MUTED;
	loaded = false;
	pendingLoad = undefined;
	changedSinceLoad = false;
	listeners.clear();
}

import { useEffect, useSyncExternalStore } from "react";
import { aoBridge } from "../lib/bridge";
import type { VoiceSettings } from "../../shared/voice-settings";

/**
 * The device's voice settings as the renderer sees them: read once from main,
 * then kept here so Settings › Voice and every composer agree without asking
 * main again on each dictation.
 */
let current: VoiceSettings | null = null;
let loading: Promise<VoiceSettings> | null = null;
const listeners = new Set<() => void>();

function publish(next: VoiceSettings) {
	current = next;
	for (const listener of listeners) listener();
}

export function getVoiceSettings(): Promise<VoiceSettings> {
	if (current) return Promise.resolve(current);
	loading ??= aoBridge.voice.getSettings().then(
		(settings) => {
			publish(settings);
			return settings;
		},
		(error: unknown) => {
			loading = null;
			throw error;
		},
	);
	return loading;
}

export async function setVoiceSettings(patch: Partial<VoiceSettings>): Promise<VoiceSettings> {
	const next = await aoBridge.voice.setSettings(patch);
	publish(next);
	return next;
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** The settings, or null until they have loaded. */
export function useVoiceSettings(): VoiceSettings | null {
	const settings = useSyncExternalStore(subscribe, () => current);
	useEffect(() => {
		void getVoiceSettings().catch(() => undefined);
	}, []);
	return settings;
}

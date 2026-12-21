import { create } from "zustand";
import type { AgentUpdateAdvisory } from "../hooks/useHarnessUpdates";
import type { AgentId } from "../lib/agent-options";

export const harnessAutoUpdateStorageKey = "ao.harnessAutoUpdate";

/** Releases already started this launch, kept outside the notice so a remount never retries one. */
export const autoAttemptedReleases = new Set<string>();

/** Automatic starts a session turned away this launch, with when: no installer ran, so the
 * release is tried again once an advisory checked after that shows no blocking session. */
export const autoDeferredReleases = new Map<string, number>();

/** Starts refused this launch, with the advisory each acted on, so a remounted notice still explains them. */
export const refusedHarnessStarts = new Map<AgentId, { error: string; advisory: AgentUpdateAdvisory }>();

function storage() {
	if (typeof window === "undefined" || !window.localStorage) return null;
	return window.localStorage;
}

function initialEnabled(): boolean {
	try {
		return storage()?.getItem(harnessAutoUpdateStorageKey) !== "false";
	} catch {
		return true;
	}
}

type HarnessAutoUpdateState = {
	enabled: boolean;
	setEnabled: (enabled: boolean) => void;
};

export const useHarnessAutoUpdateStore = create<HarnessAutoUpdateState>((set) => ({
	enabled: initialEnabled(),
	setEnabled: (enabled) => {
		try {
			storage()?.setItem(harnessAutoUpdateStorageKey, enabled ? "true" : "false");
		} catch {
			// Storage can be unavailable; the choice still holds for this launch.
		}
		set({ enabled });
	},
}));

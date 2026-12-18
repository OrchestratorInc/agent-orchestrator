import { create } from "zustand";

export const harnessAutoUpdateStorageKey = "ao.harnessAutoUpdate";

/** Releases already started this launch, kept outside the notice so a remount never retries one. */
export const autoAttemptedReleases = new Set<string>();

function storage() {
	if (typeof window === "undefined" || !window.localStorage) return null;
	return window.localStorage;
}

function initialEnabled(): boolean {
	try {
		return storage()?.getItem(harnessAutoUpdateStorageKey) === "true";
	} catch {
		return false;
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

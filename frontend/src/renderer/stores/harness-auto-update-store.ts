import { create } from "zustand";

/** Renderer storage lives under ~/.ao/electron, like the app's other UI preferences. */
export const harnessAutoUpdateStorageKey = "ao.harnessAutoUpdate";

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
	/** Install newer releases of this computer's harnesses without asking. Off by default. */
	enabled: boolean;
	setEnabled: (enabled: boolean) => void;
};

export const useHarnessAutoUpdateStore = create<HarnessAutoUpdateState>((set) => ({
	enabled: initialEnabled(),
	setEnabled: (enabled) => {
		try {
			storage()?.setItem(harnessAutoUpdateStorageKey, enabled ? "true" : "false");
		} catch {
			// The in-memory choice still applies for this launch.
		}
		set({ enabled });
	},
}));

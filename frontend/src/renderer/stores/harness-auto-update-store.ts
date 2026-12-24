import { create } from "zustand";
import type { AgentUpdateAdvisory } from "../hooks/useHarnessUpdates";
import { aoBridge } from "../lib/bridge";
import type { AgentId } from "../lib/agent-options";

export const harnessAutoUpdateStorageKey = "ao.harnessAutoUpdate";

/** Releases already started this launch, kept outside the notice so a remount never retries one. */
export const autoAttemptedReleases = new Set<string>();

/** Starts refused this launch, with the advisory each acted on, so a remounted notice still explains them. */
export const refusedHarnessStarts = new Map<AgentId, { error: string; advisory: AgentUpdateAdvisory }>();

function storage() {
	if (typeof window === "undefined" || !window.localStorage) return null;
	return window.localStorage;
}

// A side-by-side instance never updates the user's harnesses on its own; its Settings toggle still works for the launch.
function initialEnabled(): boolean {
	if (aoBridge.appState?.sideBySide?.() === true) return false;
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

import { create } from "zustand";
import type { AgentUpdateAdvisory } from "../hooks/useHarnessUpdates";
import type { AgentId } from "../lib/agent-options";

export const harnessAutoUpdateStorageKey = "ao.harnessAutoUpdate";

/** Releases already started this launch, kept outside the notice so a remount never retries one. */
export const autoAttemptedReleases = new Set<string>();

/** When a session last turned an automatic start away, by release: a later advisory may retry it. */
export const autoDeferredReleases = new Map<string, number>();

/** Starts refused this launch, with the advisory each acted on, so a remounted notice still explains them. */
export const refusedHarnessStarts = new Map<AgentId, { error: string; advisory: AgentUpdateAdvisory }>();

function storage() {
	if (typeof window === "undefined" || !window.localStorage) return null;
	return window.localStorage;
}

// A side-by-side instance never updates the user's harnesses on its own; its Settings toggle holds for the launch only.
function sideBySide(): boolean {
	return typeof window !== "undefined" && window.ao?.appState?.sideBySide?.() === true;
}

function initialEnabled(): boolean {
	if (sideBySide()) return false;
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
		if (sideBySide()) {
			set({ enabled });
			return;
		}
		try {
			storage()?.setItem(harnessAutoUpdateStorageKey, enabled ? "true" : "false");
		} catch {
			// Storage can be unavailable; the choice still holds for this launch.
		}
		set({ enabled });
	},
}));

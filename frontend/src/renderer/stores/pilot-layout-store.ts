import { create } from "zustand";
import { PILOT_PROJECT, isSharedProject } from "../../shared/pilot-tree";
import {
	activateTab, closePane, closeTab, dropTab, focusPane, initialLayout, moveTabBy, parseLayout, pruneTabs, replaceTab, resizeSplit, revealTab, splitPane,
	type DropTarget, type PilotLayout, type PilotTab, type SplitDir,
} from "../lib/pilot-layout";

export const PILOT_LAYOUT_STORAGE_KEY = "ao.pilot.layout";
/** The project that the pilot showed before panes. The first layout opens it. */
const LEGACY_PROJECT_KEY = "ao.pilot.project";

export function readPilotLayout(): PilotLayout {
	try {
		const saved = parseLayout(localStorage.getItem(PILOT_LAYOUT_STORAGE_KEY));
		if (saved) return saved;
		const legacy = localStorage.getItem(LEGACY_PROJECT_KEY);
		return initialLayout(isSharedProject(legacy) ? legacy : PILOT_PROJECT);
	} catch {
		return initialLayout(PILOT_PROJECT);
	}
}

function writePilotLayout(layout: PilotLayout) {
	try {
		localStorage.setItem(PILOT_LAYOUT_STORAGE_KEY, JSON.stringify(layout));
	} catch {
		// Storage is full or not available. The layout still works until the app closes.
	}
}

type PilotLayoutState = {
	layout: PilotLayout;
	reveal: (tab: PilotTab) => void;
	replace: (previous: string, tab: PilotTab) => void;
	activate: (paneId: string, key: string) => void;
	focus: (paneId: string) => void;
	split: (paneId: string, dir: SplitDir) => void;
	closeTab: (paneId: string, key: string) => void;
	closePane: (paneId: string) => void;
	/** Puts a tab where the user dropped it. See `dropTab`. */
	drop: (tab: PilotTab, target: DropTarget) => void;
	moveBy: (paneId: string, key: string, delta: -1 | 1) => void;
	resize: (splitId: string, sizes: number[]) => void;
	prune: (keep: (tab: PilotTab) => boolean) => void;
};

/**
 * The pilot pane layout for this device. Each action changes the layout with
 * a pure function from `lib/pilot-layout.ts` and saves the result.
 */
export const usePilotLayoutStore = create<PilotLayoutState>((set, get) => {
	const apply = (next: PilotLayout) => {
		if (next === get().layout) return;
		set({ layout: next });
		writePilotLayout(next);
	};
	return {
		layout: readPilotLayout(),
		reveal: tab => apply(revealTab(get().layout, tab)),
		replace: (previous, tab) => apply(replaceTab(get().layout, previous, tab)),
		activate: (paneId, key) => apply(activateTab(get().layout, paneId, key)),
		focus: paneId => apply(focusPane(get().layout, paneId)),
		split: (paneId, dir) => apply(splitPane(get().layout, paneId, dir)),
		closeTab: (paneId, key) => apply(closeTab(get().layout, paneId, key)),
		closePane: paneId => apply(closePane(get().layout, paneId)),
		drop: (tab, target) => apply(dropTab(get().layout, tab, target)),
		moveBy: (paneId, key, delta) => apply(moveTabBy(get().layout, paneId, key, delta)),
		resize: (splitId, sizes) => apply(resizeSplit(get().layout, splitId, sizes)),
		prune: keep => apply(pruneTabs(get().layout, keep)),
	};
});

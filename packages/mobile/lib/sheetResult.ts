// Sheets are native `formSheet` routes now, and a route can't be handed an
// `onSelect` callback the way a component could. The opener parks its callback
// here and passes the key as a route param; the sheet route looks it up when a
// choice is made.
//
// Deliberately a module-level map rather than context: the opener and the sheet
// are separate screens in the navigator, so there is no shared React subtree to
// hang a provider on. Keys are released when the route unmounts (including a
// swipe-dismiss with no selection), so a closure can't outlive its sheet.

import { branchId, selectionParams, type FilesBranch, type FilesChanges, type FilesSelection } from "./files/selection";
import type { MachineAppearance } from "./machineAppearance";
import type { MachineNameChoice } from "./pairFlow";
import type { PickedReviewer } from "./reviewerControls";

const handlers = new Map<string, (value: unknown) => void>();
let seq = 0;

/** Parks `fn` and returns the key to pass along as a route param. */
export function parkSheetResult<T>(fn: (value: T) => void): string {
	const key = `sheet-${++seq}`;
	handlers.set(key, fn as (value: unknown) => void);
	return key;
}

/** The parked callback for `key`, or undefined if it was already released. */
export function takeSheetResult<T>(key?: string): ((value: T) => void) | undefined {
	if (!key) return undefined;
	return handlers.get(key) as ((value: T) => void) | undefined;
}

export function releaseSheetResult(key?: string): void {
	if (key) handlers.delete(key);
}

/** Test seam — the map is module state, so suites must be able to reset it. */
export function resetSheetResults(): void {
	handlers.clear();
	seq = 0;
}

// Route + params for each sheet, kept here beside `parkSheetResult` so callers
// can't forget to park the callback, and so the string encoding of each param
// (route params are strings) lives in one place rather than at every call site.

/** The agent sheet; `hostId` names the machine whose agents it lists, else the current one's. */
export function agentSheetRoute(opts: { selected: string; onSelect: (id: string) => void; allowed?: string[]; mode?: "chat" | "tui"; hostId?: string }) {
	return {
		pathname: "/sheets/agent" as const,
		params: {
			resultKey: parkSheetResult(opts.onSelect),
			selected: opts.selected,
			...(opts.allowed ? { allowed: opts.allowed.join("|") } : {}),
			...(opts.mode ? { mode: opts.mode } : {}),
			...(opts.hostId ? { hostId: opts.hostId } : {}),
		},
	};
}

/** The model sheet; `hostId` names the machine, or Orchestrator Cloud, whose catalog it browses, else the current machine's. */
export function modelSheetRoute(opts: { agentId: string; projectId: string; selected: string; hostId?: string; onSelect: (id: string) => void }) {
	return {
		pathname: "/sheets/model" as const,
		params: {
			resultKey: parkSheetResult(opts.onSelect),
			agentId: opts.agentId,
			projectId: opts.projectId,
			selected: opts.selected,
			...(opts.hostId ? { hostId: opts.hostId } : {}),
		},
	};
}

/**
 * Opens the manual connection page. `fromOnboarding` travels with it so the
 * page can report the pairing itself: its result callback is released when the
 * person leaves mid-connect, and the pairing still happened.
 */
export function connectRoute(onConnected: () => void, hostId?: string, fromOnboarding = false) {
	return {
		pathname: "/connect" as const,
		params: {
			resultKey: parkSheetResult(onConnected),
			...(hostId ? { hostId } : {}),
			...(fromOnboarding ? { from: "onboarding" } : {}),
		},
	};
}

/** Opens the required-name prompt used after a new QR code is verified. */
export function machineNameSheetRoute(opts: {
	suggested: string;
	appearance: MachineAppearance;
	/** The machine being named, so the sheet can compare icons with the others. */
	hostId: string;
	onSelect: (choice: MachineNameChoice | null) => void;
}) {
	return {
		pathname: "/sheets/machine-name" as const,
		params: {
			resultKey: parkSheetResult(opts.onSelect),
			suggested: opts.suggested,
			symbol: opts.appearance.symbol,
			hostId: opts.hostId,
		},
	};
}

/** The name and look offered before a project first opens as an orchestrator; `onDone` hears once the sheet has gone, and whether it saved. */
export function orchestratorSetupSheetRoute(opts: { projectId: string; hostId: string; name: string; color: string; onDone: (saved: boolean) => void }) {
	return {
		pathname: "/sheets/orchestrator-setup" as const,
		params: { resultKey: parkSheetResult(opts.onDone), projectId: opts.projectId, hostId: opts.hostId, name: opts.name, color: opts.color },
	};
}

/** Who reviews the pull requests a chat's question offers; each change is handed back as it is made. */
export function reviewerSheetRoute(opts: { hostId: string; projectId: string; workerHarness: string; picked: PickedReviewer; onSelect: (picked: PickedReviewer) => void }) {
	return {
		pathname: "/sheets/reviewer" as const,
		params: {
			resultKey: parkSheetResult(opts.onSelect),
			hostId: opts.hostId,
			projectId: opts.projectId,
			workerHarness: opts.workerHarness,
			picked: JSON.stringify(opts.picked),
		},
	};
}

/** The Files screen's branch picker for one session. */
export function filesBranchSheetRoute(opts: { sessionId: string; hostId?: string; selected: FilesBranch; onSelect: (branch: FilesBranch) => void }) {
	return {
		pathname: "/sheets/files-branch" as const,
		params: {
			resultKey: parkSheetResult(opts.onSelect),
			sessionId: opts.sessionId,
			selected: branchId(opts.selected),
			...(opts.hostId ? { hostId: opts.hostId } : {}),
		},
	};
}

/** The Files screen's changes picker, for the branch `selection` names; `base` names what all changes compare with. */
export function filesChangesSheetRoute(opts: { sessionId: string; hostId?: string; selection: FilesSelection; base?: string; onSelect: (changes: FilesChanges) => void }) {
	return {
		pathname: "/sheets/files-changes" as const,
		params: {
			resultKey: parkSheetResult(opts.onSelect),
			sessionId: opts.sessionId,
			...selectionParams(opts.selection),
			...(opts.base ? { base: opts.base } : {}),
			...(opts.hostId ? { hostId: opts.hostId } : {}),
		},
	};
}

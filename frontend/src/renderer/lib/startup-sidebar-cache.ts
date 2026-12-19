import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";

/**
 * The local session list the sidebar showed last, so a cold launch can paint
 * it while the daemon starts instead of a blank startup screen. The shell
 * renders it with the live sidebar component (inert until the daemon answers)
 * and swaps in the live list in place.
 *
 * Lives in renderer localStorage (Electron's userData, pinned under ~/.ao), so
 * it is read synchronously on the first frame. It keeps only what the sidebar
 * draws: no message text, no connection or preview URLs, no artifact files.
 */

const STORAGE_KEY = "ao.startupSidebar";
const SNAPSHOT_VERSION = 1;
/** A snapshot older than this is not shown: the list may have changed a lot. */
export const STARTUP_SIDEBAR_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** Larger snapshots are not written, so a huge list never costs a slow first frame. */
export const STARTUP_SIDEBAR_MAX_BYTES = 750_000;
/** How long after a change the snapshot is written; later changes in that window join it. */
const WRITE_DELAY_MS = 5_000;

type StoredSnapshot = { v: number; savedAt: number; workspaces: WorkspaceSummary[] };

/** Session fields the sidebar never draws, or that must not be kept. */
const DROPPED_SESSION_FIELDS = [
	"latestMessage",
	"url",
	"previewUrl",
	"previewRevision",
	"terminalHandleId",
	"terminalGeneration",
	"provisionSteps",
	"provisionError",
	"requestedOutput",
	"reviewerConfig",
	"artifactFiles",
	"staleBinary",
	"workspaceCleanup",
] as const;

function storage(): Storage | undefined {
	try {
		return typeof window === "undefined" ? undefined : window.localStorage;
	} catch {
		return undefined;
	}
}

function slimSession(session: WorkspaceSession): WorkspaceSession {
	const slim: Record<string, unknown> = { ...session };
	for (const field of DROPPED_SESSION_FIELDS) delete slim[field];
	return slim as WorkspaceSession;
}

/** The snapshot form of a live list: every workspace, sessions without the dropped fields. */
export function slimStartupSidebarWorkspaces(workspaces: readonly WorkspaceSummary[]): WorkspaceSummary[] {
	return workspaces.map((workspace) => ({ ...workspace, sessions: workspace.sessions.map(slimSession) }));
}

/**
 * The saved list, or undefined when there is none, it is from another version,
 * older than STARTUP_SIDEBAR_MAX_AGE_MS, unreadable, or empty.
 */
export function readStartupSidebarSnapshot(now = Date.now()): WorkspaceSummary[] | undefined {
	const store = storage();
	if (!store) return undefined;
	let raw: string | null;
	try {
		raw = store.getItem(STORAGE_KEY);
	} catch {
		return undefined;
	}
	if (!raw || raw.length > STARTUP_SIDEBAR_MAX_BYTES) return undefined;
	try {
		const parsed = JSON.parse(raw) as Partial<StoredSnapshot>;
		if (parsed.v !== SNAPSHOT_VERSION || typeof parsed.savedAt !== "number" || !Array.isArray(parsed.workspaces)) return undefined;
		if (now - parsed.savedAt > STARTUP_SIDEBAR_MAX_AGE_MS || parsed.savedAt > now + 60_000) return undefined;
		const valid = parsed.workspaces.every((workspace) =>
			workspace && typeof workspace.id === "string" && typeof workspace.name === "string" && Array.isArray(workspace.sessions));
		return valid && parsed.workspaces.length > 0 ? parsed.workspaces : undefined;
	} catch {
		return undefined;
	}
}

/** Writes the snapshot now. An empty list removes it, so the next launch shows the startup screen. */
export function writeStartupSidebarSnapshot(workspaces: readonly WorkspaceSummary[], now = Date.now()): void {
	const store = storage();
	if (!store) return;
	try {
		if (workspaces.length === 0) {
			store.removeItem(STORAGE_KEY);
			return;
		}
		const snapshot: StoredSnapshot = { v: SNAPSHOT_VERSION, savedAt: now, workspaces: slimStartupSidebarWorkspaces(workspaces) };
		const raw = JSON.stringify(snapshot);
		if (raw.length > STARTUP_SIDEBAR_MAX_BYTES) {
			store.removeItem(STORAGE_KEY);
			return;
		}
		store.setItem(STORAGE_KEY, raw);
	} catch {
		// A full or unavailable store only costs the cached first frame.
	}
}

let pending: readonly WorkspaceSummary[] | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let flushOnHide = false;

function flush(): void {
	if (timer !== undefined) clearTimeout(timer);
	timer = undefined;
	const next = pending;
	pending = undefined;
	if (next) writeStartupSidebarSnapshot(next);
}

/**
 * Saves the live list a few seconds after it changes, off the busy path
 * (idle time where available), and once more as the window closes.
 */
export function scheduleStartupSidebarSnapshot(workspaces: readonly WorkspaceSummary[]): void {
	pending = workspaces;
	if (!flushOnHide && typeof window !== "undefined") {
		flushOnHide = true;
		window.addEventListener("pagehide", flush);
	}
	if (timer !== undefined) return;
	timer = setTimeout(() => {
		timer = undefined;
		const idle = typeof window !== "undefined" ? window.requestIdleCallback : undefined;
		if (idle) idle(() => flush(), { timeout: 2_000 });
		else flush();
	}, WRITE_DELAY_MS);
}

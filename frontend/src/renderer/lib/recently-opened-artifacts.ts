import { sharedArtifactURL } from "../../../../packages/shared/artifacts/shared-artifact-link";
import type { CloudCpArtifactShareView } from "./cloud-cp";

/**
 * Someone else's artifact this person opened in the app, from its link: a
 * reference to the link only. Nothing of the file is kept, and never its
 * content URL, whose view token is short-lived and grants access.
 */
export type RecentSharedArtifact = {
	linkId: string;
	name: string;
	contentType: string;
	access: "restricted" | "anyone";
	/** The link's viewer page, kept only when it is an https artifact page. */
	viewerUrl?: string;
	/** The owner's last change, as of the last open. */
	updatedAt: string;
	/** When this person last opened it here. */
	openedAt: string;
};

/** How many opened links each account keeps; the oldest goes first. */
export const MAX_RECENT_SHARED_ARTIFACTS = 20;

const STORAGE_PREFIX = "ao.artifacts.recentlyOpened.v1:";
const MAX_NAME_LENGTH = 300;
const MAX_CONTENT_TYPE_LENGTH = 200;

/** The storage key of one account's list: one per control plane and user, so accounts never share one. */
export function recentStorageKey(baseUrl: string, userId: string): string | null {
	return baseUrl && userId ? `${STORAGE_PREFIX}${baseUrl}|${userId}` : null;
}

/** Whether a storage key is one of these lists, for the storage event. */
export function isRecentStorageKey(key: string | null): boolean {
	return key === null || key.startsWith(STORAGE_PREFIX);
}

/** The entry for a link that just opened, from what the control plane said of it. */
export function recentFromView(
	view: Pick<CloudCpArtifactShareView, "linkId" | "name" | "contentType" | "updatedAt" | "access" | "viewerUrl">,
	openedAt: string,
): RecentSharedArtifact | null {
	return validEntry({ ...view, access: view.access ?? "anyone", openedAt });
}

/**
 * One account's list as stored, or empty for anything unreadable: bad JSON,
 * an unknown version, or no list. Entries that are not valid are dropped.
 */
export function readRecent(raw: string | null): RecentSharedArtifact[] {
	if (!raw) return [];
	let saved: unknown;
	try {
		saved = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!saved || typeof saved !== "object" || !("version" in saved) || saved.version !== 1
		|| !("entries" in saved) || !Array.isArray(saved.entries)) return [];
	const entries: RecentSharedArtifact[] = [];
	for (const item of saved.entries) {
		const entry = validEntry(item);
		if (entry && !entries.some((other) => other.linkId === entry.linkId)) entries.push(entry);
	}
	return entries.sort(newestOpened).slice(0, MAX_RECENT_SHARED_ARTIFACTS);
}

/** A list as stored. */
export function serializeRecent(entries: readonly RecentSharedArtifact[]): string {
	return JSON.stringify({ version: 1, entries });
}

/**
 * The list with an opened link at the top: a link already listed moves up and
 * takes the newer details. Past the limit the oldest is dropped.
 */
export function upsertRecent(
	entries: readonly RecentSharedArtifact[],
	entry: RecentSharedArtifact,
): { entries: RecentSharedArtifact[]; added: boolean; evicted: boolean } {
	const rest = entries.filter((other) => other.linkId !== entry.linkId);
	const added = rest.length === entries.length;
	const next = [entry, ...rest].sort(newestOpened);
	return { entries: next.slice(0, MAX_RECENT_SHARED_ARTIFACTS), added, evicted: next.length > MAX_RECENT_SHARED_ARTIFACTS };
}

/** The list without one link. */
export function removeRecent(entries: readonly RecentSharedArtifact[], linkId: string): RecentSharedArtifact[] {
	return entries.filter((entry) => entry.linkId !== linkId);
}

function validEntry(item: unknown): RecentSharedArtifact | null {
	if (!item || typeof item !== "object") return null;
	const value = item as Record<string, unknown>;
	const { linkId, name, contentType, access, viewerUrl, updatedAt, openedAt } = value;
	if (typeof linkId !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(linkId)) return null;
	if (typeof name !== "string" || typeof contentType !== "string") return null;
	if (access !== "restricted" && access !== "anyone") return null;
	if (typeof updatedAt !== "string" || typeof openedAt !== "string" || Number.isNaN(Date.parse(openedAt))) return null;
	const viewer = typeof viewerUrl === "string" ? viewerPage(viewerUrl) : null;
	return {
		linkId,
		name: name.slice(0, MAX_NAME_LENGTH),
		contentType: contentType.slice(0, MAX_CONTENT_TYPE_LENGTH),
		access,
		...(viewer ? { viewerUrl: viewer } : {}),
		updatedAt,
		openedAt,
	};
}

/**
 * An https artifact page (/artifact/<id>), or null. The control plane names the
 * viewer, which may be a staging one, so any origin of that shape is kept; the
 * page opens only in the browser, never in the app's own windows.
 */
function viewerPage(raw: string): string | null {
	try {
		return sharedArtifactURL(raw, [new URL(raw).origin]);
	} catch {
		return null;
	}
}

function newestOpened(left: RecentSharedArtifact, right: RecentSharedArtifact): number {
	return Date.parse(right.openedAt) - Date.parse(left.openedAt);
}

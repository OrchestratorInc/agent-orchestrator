/**
 * Unpublishes the public links of artifacts the person deletes, so a deleted
 * file's link stops working with it. Only the app window can unpublish (the
 * main process holds the sign-in and the link IDs), so every delete the person
 * clicks goes through here; the daemon's own deletes never reach a published
 * file, since auto-expiry keeps sessions that still have artifacts.
 *
 * It runs in two steps around the delete: the links are looked up first, while
 * the files are still there to name them, and unpublished only once the delete
 * succeeded, so a delete that fails leaves its links working.
 */
import type { TFunction } from "i18next";
import type { CloudShareFile, HostShareLink } from "../../shared/cloud-share";
import { apiClient } from "./api-client";
import { findHostShareLink } from "./artifacts";
import { useUiStore } from "../stores/ui-store";
import { sessionArchiveDeletedFiles, sessionArtifacts, STANDALONE_WORKSPACE_ID, type SessionArtifact, type WorkspaceSession } from "../types/workspace";
import { aoBridge } from "./bridge";
import { clientForHost } from "./host-clients";

/** A file to unpublish, as the share panel names it, without the control plane. */
export type UnpublishTarget = Omit<CloudShareFile, "baseUrl" | "shareId">;

/** The part of the share bridge unpublishing uses. */
export type UnpublishBridge = Pick<typeof aoBridge.cloudShare, "inspect" | "unpublish" | "hostLinks">;

/**
 * An artifact as a delete names it: its ID when it has one, its path, its
 * link when a local file is published, and a cloud file's committed version.
 */
export type DeletedArtifact = { id?: string; path: string; shareUrl?: string; sha256?: string };

/** The links a delete will unpublish once it succeeds. */
export interface PendingUnpublish {
	/**
	 * Unpublishes the links and resolves to how many are still live: those
	 * that could not be looked up or unpublished, signed out or offline among
	 * them. It never throws: the delete already happened, and the caller warns
	 * about the links left live. The links of keptArtifactIds, artifacts the
	 * delete kept after all, stay and are not counted.
	 */
	unpublish(keptArtifactIds?: readonly string[]): Promise<number>;
}

const NOTHING_TO_UNPUBLISH: PendingUnpublish = { unpublish: async () => 0 };

const listeners = new Set<() => void>();

/**
 * Publishes made here, running or done, by control plane, host, session and
 * artifact ID, or path for a file without one, with the file each publishes. A
 * done one is kept until a delete covers its file: the file shows its link only
 * once its artifact list is read again, which can come after the delete, or not
 * at all if that read fails.
 */
const publishes = new Map<string, { baseUrl: string; target: UnpublishTarget; done: Promise<unknown> }>();

/** How many publishes are kept; past it, the oldest go first. */
const MAX_TRACKED_PUBLISHES = 200;

function publishKey(baseUrl: string, target: Pick<UnpublishTarget, "hostId" | "sessionId" | "path" | "artifactId">): string {
	const file = target.artifactId ? ["", target.artifactId] : [target.path];
	return JSON.stringify([baseUrl, target.hostId ?? null, target.sessionId, ...file]);
}

/**
 * Records a publish. A delete of its file, started while it runs or before the
 * file's list shows the link, waits for it and then looks up the link it made.
 */
export function trackPublish(baseUrl: string, target: UnpublishTarget, done: Promise<unknown>): void {
	const key = publishKey(baseUrl, target);
	const previous = publishes.get(key);
	const settled = previous ? Promise.allSettled([previous.done, done]).then(() => undefined) : done;
	publishes.delete(key);
	publishes.set(key, { baseUrl, target, done: settled });
	for (const oldest of publishes.keys()) {
		if (publishes.size <= MAX_TRACKED_PUBLISHES) break;
		publishes.delete(oldest);
	}
}

/**
 * What a delete removes: one file, or every file of a session when path is
 * unset, on the remote host hostId names, or on this computer when unset. A
 * file's artifact ID, when it and a publish both have one, matches the publish
 * made on it before it moved, and not one of another file once at its path.
 */
export type DeleteScope = { hostId?: string; sessionId: string; path?: string; id?: string };

/**
 * Waits for the publishes made on what a delete removes, and returns each one's
 * key and file, at the path the delete names the file by.
 */
async function settledPublishes(baseUrl: string, deleting: readonly DeleteScope[]): Promise<{ key: string; target: UnpublishTarget }[]> {
	const running = [...publishes].flatMap(([key, { baseUrl: published, target, done }]) => {
		const scope = published !== baseUrl ? undefined : deleting.find(({ hostId, sessionId, path, id }) =>
			(hostId ?? null) === (target.hostId ?? null)
			&& sessionId === target.sessionId
			&& (path === undefined || (id && target.artifactId ? id === target.artifactId : path === target.path)));
		return scope ? [{ key, done, target: { ...target, path: scope.path ?? target.path } }] : [];
	});
	await Promise.allSettled(running.map(({ done }) => done));
	return running;
}

/** Calls listener after links were unpublished here, so link lists are read again. */
export function onArtifactLinksUnpublished(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/**
 * Warns that a delete went ahead while some of its links could not be
 * unpublished: anyone with one can still open the deleted file.
 */
export function warnLinksStillLive(t: TFunction, count: number): void {
	if (count <= 0) return;
	useUiStore.getState().showGlobalToast(t("links.stillLive", { count }), t("links.stillLiveBody", { count }), {
		tone: "error",
		dismissible: true,
	});
}

/** One link a session's file was published to, from the saved records, which outlive the file. */
export interface SessionLink {
	baseUrl: string;
	shareId: string;
	/** The file by its ID, or by its path in a record from before files had one. */
	artifactId?: string;
	path?: string;
	/** Whether the link worked when last checked. */
	active: boolean;
	/** Whether the daemon confirmed the file is gone from the session's folder. */
	missing: boolean;
}

/** The links recorded for a session's files, on the remote host hostId names, or on this computer. */
async function recordedLinks(recordSession: string, hostId?: string): Promise<SessionLink[]> {
	const remote = hostId !== undefined || recordSession.startsWith("host:");
	const { data, error, response } = remote
		? await (hostId ? clientForHost(hostId) : apiClient).GET("/api/v1/share-links")
		: await apiClient.GET("/api/v1/sessions/{sessionId}/share-links", { params: { path: { sessionId: recordSession } } });
	if (error) {
		// A remote daemon too old for the records keeps none.
		if (hostId && (response?.status === 404 || response?.status === 501)) return [];
		throw error;
	}
	const missing = new Set(data?.missingFiles);
	return Object.entries(data?.records ?? {}).flatMap(([key, { shareId, url }]): SessionLink[] => {
		let parts: unknown;
		try {
			parts = JSON.parse(key);
		} catch {
			return [];
		}
		if (!Array.isArray(parts) || parts[1] !== recordSession) return [];
		const [baseUrl, , path, artifactId] = parts as string[];
		return [{ baseUrl, shareId, active: Boolean(url), missing: missing.has(key), ...(artifactId ? { artifactId } : { path }) }];
	});
}

/**
 * Every link a session's files were published to, those of files no longer
 * there included. A remote host's session has links recorded on this computer
 * and on the host. It throws when the records cannot be read.
 */
export async function sessionLinks({ id, hostId }: Pick<WorkspaceSession, "id" | "hostId">): Promise<SessionLink[]> {
	if (!hostId) return recordedLinks(id);
	return (await Promise.all([recordedLinks(`host:${hostId}/${id}`), recordedLinks(id, hostId)])).flat();
}

/** sessionLinks for a delete: a publish still running is waited for, so its link is among them. */
export async function sessionLinksToDelete(baseUrl: string, session: Pick<WorkspaceSession, "id" | "hostId">): Promise<SessionLink[]> {
	await settledPublishes(baseUrl, [{ hostId: session.hostId, sessionId: session.id }]);
	return sessionLinks(session);
}

/** How many of these links a delete would stop, for its confirm. */
export function countActiveLinks(baseUrl: string, links: readonly SessionLink[]): number {
	return new Set(links.filter((link) => link.active && link.baseUrl === baseUrl).map(({ shareId }) => shareId)).size;
}

/**
 * Unpublishes a deleted session's links and resolves to how many may still
 * work, for warnLinksStillLive. It never throws.
 */
export async function closeSessionLinks(
	baseUrl: string,
	links: readonly SessionLink[],
	bridge: Pick<typeof aoBridge.cloudShare, "list" | "unpublish"> = aoBridge.cloudShare,
): Promise<number> {
	if (links.length === 0) return 0;
	const shares = baseUrl ? await bridge.list(baseUrl).then((list) => list.shares, () => undefined) : undefined;
	const byShare = new Map(links.map((link) => [link.shareId, link]));
	const results = await Promise.allSettled([...byShare.values()].map(async (link) => {
		if (link.baseUrl !== baseUrl) throw new Error("The link is on another control plane.");
		if (shares?.find((share) => share.id === link.shareId)?.revokedAt) return;
		await bridge.unpublish(baseUrl, link.shareId);
	}));
	for (const listener of listeners) listener();
	return results.filter((result) => result.status === "rejected").length;
}

/** The published artifacts among those a delete removes. */
export function publishedArtifacts<T extends Pick<DeletedArtifact, "shareUrl">>(artifacts: readonly T[]): T[] {
	return artifacts.filter((artifact) => Boolean(artifact.shareUrl));
}

/**
 * Whether a delete must look an artifact's link up. A local file says whether
 * it is published (its shareUrl, from this computer's records), as does a
 * remote host's file once matched to this computer's host links. A cloud
 * file's list never does: its link is recorded on this computer by org,
 * session and artifact ID, so each one is looked up.
 */
export function mayBePublished(session: Pick<WorkspaceSession, "cloud">, artifact: Pick<DeletedArtifact, "shareUrl">): boolean {
	return Boolean(session.cloud) || Boolean(artifact.shareUrl);
}

/**
 * The share file of a session's artifact. A cloud file carries its committed
 * version, so looking its link up reads only this computer's records. A local file's project only names
 * the document a publish writes to, but the main process requires one, so a
 * session without a project uses the Scratchpad's, as the session view does.
 */
export function unpublishTarget(
	session: Pick<WorkspaceSession, "id" | "cloud"> & { workspaceId?: string; hostId?: string },
	artifact: DeletedArtifact,
): UnpublishTarget {
	const artifactId = artifact.id ? { artifactId: artifact.id } : {};
	if (session.cloud) {
		const fingerprint = artifact.sha256 ? { fingerprint: artifact.sha256 } : {};
		return { source: "cloud", orgId: session.cloud.orgId, sessionId: session.id, path: artifact.path, projectId: "", ...artifactId, ...fingerprint };
	}
	const projectId = session.workspaceId || STANDALONE_WORKSPACE_ID;
	if (session.hostId) return { source: "host", hostId: session.hostId, sessionId: session.id, path: artifact.path, projectId, ...artifactId };
	return { sessionId: session.id, path: artifact.path, projectId, ...artifactId };
}

/** The files whose links a delete of these artifacts must look up and unpublish. */
export function deleteUnpublishTargets(
	session: Pick<WorkspaceSession, "id" | "cloud" | "hostId"> & { workspaceId?: string },
	artifacts: readonly DeletedArtifact[],
): UnpublishTarget[] {
	return artifacts.filter((artifact) => mayBePublished(session, artifact)).map((artifact) => unpublishTarget(session, artifact));
}

/**
 * Some of a session's artifacts with their links. A remote daemon lists none,
 * so a remote host's files take theirs from this computer's host links.
 */
function artifactsWithLinks(session: WorkspaceSession, artifacts: readonly SessionArtifact[], hostLinks: readonly HostShareLink[]): DeletedArtifact[] {
	const { hostId } = session;
	return artifacts.map((artifact) => {
		const link = hostId && !artifact.shareUrl ? findHostShareLink(hostLinks, hostId, session.id, artifact) : undefined;
		return link ? { ...artifact, shareUrl: link.url } : artifact;
	});
}

/**
 * The files whose links deleting a session's artifacts must look up and
 * unpublish. A remote host's session needs this computer's host links.
 */
export function sessionUnpublishTargets(session: WorkspaceSession, hostLinks: readonly HostShareLink[] = []): UnpublishTarget[] {
	return deleteUnpublishTargets(session, artifactsWithLinks(session, sessionArtifacts(session), hostLinks));
}

/**
 * deleteUnpublishTargets, reading this computer's host links at the delete for
 * a remote host's files, rather than trusting a list that may not have loaded
 * or may be empty while signed out. When they cannot be read, every file is
 * looked up.
 */
export async function deleteTargets(
	baseUrl: string,
	session: Pick<WorkspaceSession, "id" | "cloud" | "hostId"> & { workspaceId?: string },
	artifacts: readonly DeletedArtifact[],
	bridge: UnpublishBridge = aoBridge.cloudShare,
): Promise<UnpublishTarget[]> {
	const { hostId } = session;
	if (!hostId || !baseUrl) return deleteUnpublishTargets(session, artifacts);
	const hostLinks = await bridge.hostLinks(baseUrl).catch(() => undefined);
	if (!hostLinks) return artifacts.map((artifact) => unpublishTarget(session, artifact));
	return deleteUnpublishTargets(session, artifacts.map((artifact) => {
		const link = artifact.shareUrl ? undefined : findHostShareLink(hostLinks, hostId, session.id, artifact);
		return link ? { ...artifact, shareUrl: link.url } : artifact;
	}));
}

/** deleteTargets for every artifact of a session. */
export function sessionDeleteTargets(baseUrl: string, session: WorkspaceSession, bridge: UnpublishBridge = aoBridge.cloudShare): Promise<UnpublishTarget[]> {
	return deleteTargets(baseUrl, session, sessionArtifacts(session), bridge);
}

/**
 * prepareUnpublish for archiving a session with its artifacts deleted: only the
 * files the archive deletes lose their links, so files it keeps stay published.
 */
export async function prepareArchiveUnpublish(baseUrl: string, session: WorkspaceSession, bridge: UnpublishBridge = aoBridge.cloudShare): Promise<PendingUnpublish> {
	const deleted = sessionArchiveDeletedFiles(session);
	const deleting: DeleteScope[] = session.artifactDeleteKeepsOtherFiles
		? deleted.map(({ id, path }) => ({ hostId: session.hostId, sessionId: session.id, path, id }))
		: [{ hostId: session.hostId, sessionId: session.id }];
	return prepareUnpublish(baseUrl, await deleteTargets(baseUrl, session, deleted, bridge), { deleting, bridge });
}

/**
 * What a delete's confirm counts as published: the local files known to be
 * (`known`) and the cloud files whose links must be looked up first (`lookup`).
 */
export type PublishedCheck = { known: number; lookup: UnpublishTarget[] };

export const NOTHING_PUBLISHED: PublishedCheck = { known: 0, lookup: [] };

/** The PublishedCheck of deleting these artifacts of one session. */
export function publishedCheck(
	session: Pick<WorkspaceSession, "id" | "cloud" | "hostId"> & { workspaceId?: string },
	artifacts: readonly DeletedArtifact[],
): PublishedCheck {
	if (session.cloud) return { known: 0, lookup: deleteUnpublishTargets(session, artifacts) };
	return { known: publishedArtifacts(artifacts).length, lookup: [] };
}

/** The PublishedCheck of deleting a whole session's artifacts; see sessionUnpublishTargets for hostLinks. */
export function sessionPublishedCheck(session: WorkspaceSession | undefined, hostLinks: readonly HostShareLink[] = []): PublishedCheck {
	return session ? publishedCheck(session, artifactsWithLinks(session, sessionArtifacts(session), hostLinks)) : NOTHING_PUBLISHED;
}

/** The PublishedCheck of archiving a session with its artifacts deleted, which may keep some of its files. */
export function archivePublishedCheck(session: WorkspaceSession | undefined, hostLinks: readonly HostShareLink[] = []): PublishedCheck {
	return session ? publishedCheck(session, artifactsWithLinks(session, sessionArchiveDeletedFiles(session), hostLinks)) : NOTHING_PUBLISHED;
}

/** Adds checks up, for a delete that spans sessions. */
export function combinePublishedChecks(checks: readonly PublishedCheck[]): PublishedCheck {
	return { known: checks.reduce((sum, check) => sum + check.known, 0), lookup: checks.flatMap((check) => check.lookup) };
}

/**
 * How many of these files have a link recorded on this computer. A file that
 * cannot be looked up is not counted: this only words a confirm.
 */
export async function countPublished(baseUrl: string, files: readonly UnpublishTarget[], bridge: UnpublishBridge = aoBridge.cloudShare): Promise<number> {
	if (!baseUrl || files.length === 0) return 0;
	const lookups = await Promise.allSettled(files.map((file) => bridge.inspect({ ...file, baseUrl }, { linkOnly: true })));
	return new Set(lookups.flatMap((lookup) => lookup.status === "fulfilled" && lookup.value.shareId ? [lookup.value.shareId] : [])).size;
}

/**
 * Looks up the links of files about to be deleted. Call it before the
 * delete, then `unpublish` once the delete succeeded. It never throws.
 * `deleting` names what the delete removes, so a publish still running on it
 * is waited for and its link looked up too; it defaults to `files`.
 */
export async function prepareUnpublish(
	baseUrl: string,
	known: readonly UnpublishTarget[],
	{ deleting = known, bridge = aoBridge.cloudShare }: { deleting?: readonly DeleteScope[]; bridge?: UnpublishBridge } = {},
): Promise<PendingUnpublish> {
	const isKept = ({ artifactId }: UnpublishTarget, keptArtifactIds: readonly string[]) => artifactId !== undefined && keptArtifactIds.includes(artifactId);
	if (!baseUrl) return { unpublish: async (keptArtifactIds = []) => known.filter((file) => !isKept(file, keptArtifactIds)).length };
	const settled = await settledPublishes(baseUrl, deleting);
	const publishedMeanwhile = settled.map(({ target }) => target)
		.filter((target) => !known.some((file) => publishKey(baseUrl, file) === publishKey(baseUrl, target)));
	const files = [...known, ...publishedMeanwhile];
	if (files.length === 0) return NOTHING_TO_UNPUBLISH;
	const lookups = await Promise.allSettled(files.map((file) => bridge.inspect({ ...file, baseUrl }, { linkOnly: true })));
	return {
		unpublish: async (keptArtifactIds = []) => {
			// The files are gone: their publishes no longer need finding.
			for (const { key, target } of settled) if (!isKept(target, keptArtifactIds)) publishes.delete(key);
			const shareIds = new Set<string>();
			const keptShareIds = new Set<string>();
			let unresolved = 0;
			lookups.forEach((lookup, index) => {
				const kept = isKept(files[index], keptArtifactIds);
				if (lookup.status === "rejected") unresolved += kept ? 0 : 1;
				else if (lookup.value.shareId) (kept ? keptShareIds : shareIds).add(lookup.value.shareId);
			});
			for (const shareId of keptShareIds) shareIds.delete(shareId);
			if (shareIds.size === 0) return unresolved;
			const results = await Promise.allSettled([...shareIds].map((shareId) => bridge.unpublish(baseUrl, shareId)));
			for (const listener of listeners) listener();
			return unresolved + results.filter((result) => result.status === "rejected").length;
		},
	};
}

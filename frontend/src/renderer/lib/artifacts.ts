import {
	isOrchestratorSession,
	sessionDeliverables,
	STANDALONE_WORKSPACE_ID,
	type ArtifactKind,
	type SessionArtifact,
	type WorkspaceSummary,
	type WorkspaceSession,
} from "../types/workspace";
import { deliverableArtifacts, type ArtifactBundle } from "../../../../packages/shared/artifacts/deliverables";
import { artifactFileType as fileType, artifactTitle as fileTitle, isBoardPath, isSheetPath, type ArtifactFileType } from "../../../../packages/shared/artifacts/artifact-names";
export { isSlidesOrSheet } from "../../../../packages/shared/artifacts/artifact-names";
import type { KeptArtifactSet } from "../hooks/useKeptArtifacts";
import type { TFunction } from "i18next";
import type { CloudShareAccess, HostShareLink } from "../../shared/cloud-share";
import { CloudCpError } from "./cloud-cp/errors";
import type { CloudCpSharedArtifact } from "./cloud-cp/types";
import { fileMediaKind } from "./file-media";
import { isSvgPath } from "./image-files";
import { sessionUiKey } from "./hosts";
import { moreArtifactsOn } from "./more-artifacts";
import { queryClient } from "./query-client";
import { isArchivedSession } from "./standalone-archive";

const namedAsSheet = (path: string) => isSheetPath(path) && moreArtifactsOn(queryClient);
const namedAsBoard = (path: string) => isBoardPath(path) && moreArtifactsOn(queryClient);

/** An artifact's file name as a person would say it. A spreadsheet page is named as one only in the More Artifacts preview. */
export function artifactTitle(name: string): string {
	return fileTitle(namedAsSheet(name) || namedAsBoard(name) ? name.replace(/\.(?:sheet|board)(?=\.html?$)/i, "") : name);
}

export function artifactFileType(artifact: { kind: ArtifactKind; path: string }): ArtifactFileType {
	return namedAsSheet(artifact.path) ? "spreadsheet" : namedAsBoard(artifact.path) ? "diagram" : fileType(artifact);
}

/** The largest text artifact that can be edited in the viewer. */
export const MAX_ARTIFACT_TEXT_BYTES = 256 * 1024;
/** The largest page whose text can be edited in place. */
export const MAX_ARTIFACT_SOURCE_BYTES = 8 * 1024 * 1024;

/** One artifact file in the Artifacts list, with the session that wrote it. */
export type ArtifactRow = {
	/** The artifact's identity, kept when its file is renamed. */
	id?: string;
	path: string;
	/** Paths the file had before it was renamed, latest last, from its session's artifact list. */
	previousPaths?: readonly string[];
	name: string;
	kind: ArtifactKind;
	previewUrl?: string;
	inlineUrl?: string;
	rawUrl?: string;
	updatedAt: string;
	/** The file's bytes, where its list gives them. */
	size?: number;
	sessionId: string;
	sessionTitle: string;
	cloud?: WorkspaceSession["cloud"];
	/** The remote host the session runs on; undefined for this computer's own and Cloud sessions. */
	hostId?: string;
	/** Undefined for a Scratchpad session. */
	projectId?: string;
	/** Set on a file its agent registered as an artifact: only those take new comments. */
	registered?: boolean;
	/** Set on a row that stands for a bundle directory; `path` is a file inside it. */
	bundle?: ArtifactBundle;
	/** A cloud file's committed version (SHA-256), from its session's artifact list. */
	sha256?: string;
	/** The file's link while it is published; unset when it is not shared. */
	shareUrl?: string;
	/**
	 * Who that link opens for, as recorded with the link and corrected by the
	 * link list once it is read: restricted, only the owner and the people
	 * invited, or anyone. Unset while not known.
	 */
	shareAccess?: CloudShareAccess;
	/**
	 * Set on a row from an archived session. Its files are view only: they can
	 * be previewed, commented on, shared, downloaded or deleted, not edited,
	 * and their comments are not sent to the agent.
	 */
	archived?: boolean;
	/**
	 * Set on a row no session lists any more, archived as well: its session was
	 * deleted with its artifacts kept, or its project was removed. It opens no
	 * session; a new one can start from it.
	 */
	kept?: "session-deleted" | "project-removed";
	/**
	 * Set on a link someone else published and shared with this person, by
	 * their email or a team they are in, or one they opened from its page. It
	 * has no session; it opens through the link's viewer access.
	 */
	shared?: { linkId: string; viewerUrl?: string; access: CloudShareAccess; contentType?: string };
};

/** A session's artifact as a row, for drawing its preview. `hostId` names the machine when the session itself does not. */
export function sessionArtifactRow(session: WorkspaceSession, artifact: SessionArtifact, hostId?: string): ArtifactRow {
	return { ...artifact, sessionId: session.id, sessionTitle: session.title, cloud: session.cloud, hostId: session.hostId ?? hostId };
}

/** The group ID of the links shared with this person. */
export const SHARED_WITH_ME_GROUP_ID = "shared-with-me";

/** What a shared link's row is made from: a listed link, or one opened from its page. */
export type SharedArtifactLink = Pick<CloudCpSharedArtifact, "linkId" | "name" | "contentType" | "updatedAt" | "access" | "viewerUrl">
	& Partial<Pick<CloudCpSharedArtifact, "via" | "teams" | "workspaces">>;

/**
 * The team or workspace a link reached this person through, for its row: a
 * link shared with their email names neither.
 */
export function sharedThrough(item: SharedArtifactLink): string {
	if (item.via === "team") return item.teams?.[0]?.name ?? "";
	if (item.via === "workspace") return item.workspaces?.[0]?.name ?? "";
	return "";
}

/**
 * Whether viewing a shared link failed because it does not open for this
 * person: gone (404), or there but not shared with them (403).
 */
export function isSharedLinkUnavailable(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status === 404 || error.status === 403);
}

/** A shared link's row; see ArtifactRow.shared. */
export function sharedArtifactRow(item: SharedArtifactLink): ArtifactRow {
	const name = item.name;
	const kind: ArtifactKind = /^text\/html\b/i.test(item.contentType) || /\.html?$/i.test(name)
		? "html"
		: /^text\/markdown\b/i.test(item.contentType) || /\.(md|markdown)$/i.test(name) ? "markdown" : "file";
	return {
		id: `shared:${item.linkId}`,
		path: name,
		name,
		kind,
		updatedAt: item.updatedAt,
		sessionId: `shared:${item.linkId}`,
		// Where a session's file names its session, a team's link names the team.
		sessionTitle: sharedThrough(item),
		shared: { linkId: item.linkId, ...(item.viewerUrl ? { viewerUrl: item.viewerUrl } : {}), access: item.access, ...(item.contentType ? { contentType: item.contentType } : {}) },
	};
}

/**
 * The links shared with this person as one Cloud group, newest change first,
 * or undefined when there are none.
 */
export function sharedArtifactGroup(items: readonly CloudCpSharedArtifact[] | undefined, name: string): ArtifactGroup | undefined {
	const rows = (items ?? []).map(sharedArtifactRow).sort(newestFirst);
	return rows.length > 0 ? { id: SHARED_WITH_ME_GROUP_ID, name, isScratchpad: false, cloud: true, rows } : undefined;
}

/**
 * Whether this person may change or take a copy of a session's artifact files:
 * edit, restore a version, delete, download, copy their contents or copy them
 * to this machine. A local session's files are always theirs. A cloud
 * session's belong to the person who started it, and every other member of
 * the organization only views them; the control plane refuses their edits,
 * restores and deletes. A control plane too old to name the creator leaves
 * the decision to the server. `cloudUserId` is the control-plane ID
 * (useCloudMeUserId), not the desktop's account ID, and undefined until known,
 * when the files stay view only.
 */
export function canChangeSessionArtifacts(cloud: WorkspaceSession["cloud"], cloudUserId: string | undefined): boolean {
	if (!cloud?.createdByUserId) return true;
	return cloud.createdByUserId === cloudUserId;
}

/**
 * What to show when the control plane refused a change to a session's artifact
 * file: its 403 artifact_not_owner reads as `viewOnly`, anything else as is.
 * canChangeSessionArtifacts offers the change on a session with no creator on
 * record, since that looks the same as an older control plane, so this is what
 * a member sees when they try it.
 */
export function artifactChangeError(error: unknown, viewOnly: string): unknown {
	return error instanceof CloudCpError && error.code === "artifact_not_owner" ? new Error(viewOnly) : error;
}

/**
 * An artifact's place across hosts, for selection and list keys. A remote
 * host's session ID can equal one on this computer, so its key names the host
 * too. What is saved about an artifact uses savedArtifactKey.
 */
export function artifactKey(artifact: Pick<ArtifactRow, "sessionId" | "path"> & { hostId?: string }): string {
	return artifact.hostId
		? JSON.stringify([artifact.sessionId, artifact.path, artifact.hostId])
		: JSON.stringify([artifact.sessionId, artifact.path]);
}

/**
 * The key pins and opens are saved under: the artifact's ID, which a rename
 * keeps, else its path (artifactKey), as everything was saved before. The two
 * never match each other: a path key has no empty part.
 */
export function savedArtifactKey(artifact: Pick<ArtifactRow, "id" | "sessionId" | "path"> & { hostId?: string }): string {
	return artifact.id ? JSON.stringify([artifact.sessionId, "", artifact.hostId ?? "", artifact.id]) : artifactKey(artifact);
}

/** When an artifact was last opened, from what is saved under its ID and, from before, its path. */
export function artifactOpenedAt(artifact: Parameters<typeof savedArtifactKey>[0], opened: ReadonlyMap<string, number>): number | undefined {
	return opened.get(savedArtifactKey(artifact)) ?? opened.get(artifactKey(artifact));
}

/** Whether a saved key names an artifact by its path; quotes inside a path are escaped, so it cannot look like an ID's. */
export function isPathKey(key: string): boolean {
	return !key.includes(',"",');
}

/** What moving pins and opens to artifact IDs reads of a file. */
export type SavedArtifactFile = Pick<ArtifactRow, "id" | "sessionId" | "path" | "previousPaths" | "hostId">;

/**
 * The ID key for each path key: the artifact's now at that path, or else the
 * one renamed away from it the fewest renames ago (as artifactAtPath). Two
 * renamed equally long ago cannot be told apart, so the path is left out.
 * Takes every file, not only the listed ones: a file the lists hide still
 * holds its path.
 */
export function savedKeysByPath(files: readonly SavedArtifactFile[]): ReadonlyMap<string, string> {
	const byPath = new Map(files.map((file) => [artifactKey(file), savedArtifactKey(file)]));
	const renamed = new Map<string, { key: string | undefined; renames: number }>();
	for (const file of files) {
		const previous = file.id ? file.previousPaths ?? [] : [];
		for (const path of new Set(previous)) {
			const from = artifactKey({ ...file, path });
			if (byPath.has(from)) continue;
			const renames = previous.length - 1 - previous.lastIndexOf(path);
			const best = renamed.get(from);
			if (!best || renames < best.renames) renamed.set(from, { key: savedArtifactKey(file), renames });
			else if (renames === best.renames && best.key !== savedArtifactKey(file)) best.key = undefined;
		}
	}
	for (const [from, { key }] of renamed) {
		if (key) byPath.set(from, key);
	}
	return byPath;
}

/**
 * Pins saved by path, moved to their artifact's ID (savedKeysByPath). A pin
 * with no such artifact stays as saved. Returns `pins` itself when
 * nothing moved.
 */
export function pinsByArtifactId(pins: readonly string[], files: readonly SavedArtifactFile[]): readonly string[] {
	if (!pins.some(isPathKey)) return pins;
	const byPath = savedKeysByPath(files);
	const moved = [...new Set(pins.map((pin) => byPath.get(pin) ?? pin))];
	return moved.length === pins.length && moved.every((pin, index) => pin === pins[index]) ? pins : moved;
}

/** One project's artifacts, newest first. */
export type ArtifactGroup = {
	/** The workspace id; STANDALONE_WORKSPACE_ID for the Scratchpad. */
	id: string;
	name: string;
	isScratchpad: boolean;
	/** A Cloud project's group. */
	cloud: boolean;
	/** The remote host the project is on; undefined for this computer's and Cloud projects. */
	hostId?: string;
	rows: ArtifactRow[];
};

/**
 * Groups the listed artifacts of local, remote-host and cloud sessions by
 * project, orchestrators included: they get the same artifact directory and
 * listing rule as workers. An archived session's rows are kept, marked
 * archived: artifacts are deleted only when the person deletes them. Projects
 * without artifacts are left out; rows sort newest first and groups by their
 * newest row. A remote host's group ID names the host, since its project IDs
 * can equal this computer's. An orchestrator's rows carry `orchestratorTitle` as their session title
 * when given, since its own title is only its session ID.
 */
export function groupArtifactsByProject(workspaces: readonly WorkspaceSummary[], orchestratorTitle?: string): ArtifactGroup[] {
	const groups: ArtifactGroup[] = [];
	for (const workspace of workspaces) {
		const { hostId } = workspace;
		const isScratchpad = workspace.id === STANDALONE_WORKSPACE_ID;
		const rows = workspace.sessions
			.flatMap((session) =>
				sessionDeliverables(session).map((artifact): ArtifactRow => ({
					...(artifact.id ? { id: artifact.id } : {}),
					path: artifact.path,
					...(artifact.previousPaths?.length ? { previousPaths: artifact.previousPaths } : {}),
					name: artifact.name,
					kind: artifact.kind,
					previewUrl: artifact.previewUrl,
					inlineUrl: artifact.inlineUrl,
					rawUrl: artifact.rawUrl,
					updatedAt: artifact.updatedAt,
					size: artifact.size,
					sessionId: session.id,
					sessionTitle: orchestratorTitle && isOrchestratorSession(session) ? orchestratorTitle : session.title,
					cloud: session.cloud,
					...(hostId ? { hostId } : {}),
					projectId: isScratchpad ? undefined : workspace.id,
					...(artifact.registered ? { registered: true } : {}),
					bundle: artifact.bundle,
					...(artifact.shareUrl ? { shareUrl: artifact.shareUrl } : {}),
					...(artifact.shareUrl && artifact.shareAccess ? { shareAccess: artifact.shareAccess } : {}),
					...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
					...(isArchivedSession(session) ? { archived: true } : {}),
				})),
			)
			.sort(newestFirst);
		if (rows.length === 0) continue;
		groups.push({ id: sessionUiKey(workspace.id, hostId), name: workspace.name, isScratchpad, cloud: workspace.kind === "cloud", ...(hostId ? { hostId } : {}), rows });
	}
	return groups.sort((left, right) => newestFirst(left.rows[0], right.rows[0]));
}

/** The group of kept artifacts whose project is gone, or that never had one. */
export const NO_PROJECT_GROUP_ID = "__no-project__";

/**
 * Adds this computer's kept artifacts to the groups. A set whose project is
 * still listed joins that project's group, made if the project has no other
 * artifacts; every other set joins one group with no project, `noProjectName`.
 * Rows are view only and sort with the rest, newest first.
 */
export function withKeptArtifacts(
	groups: readonly ArtifactGroup[],
	kept: readonly KeptArtifactSet[] | undefined,
	projects: readonly Pick<WorkspaceSummary, "id" | "name" | "kind" | "hostId">[],
	noProjectName: string,
): ArtifactGroup[] {
	if (!kept?.length) return [...groups];
	const out = [...groups];
	const touched = new Set<number>();
	for (const set of kept) {
		const project = set.projectId
			? projects.find((candidate) => candidate.id === set.projectId && !candidate.hostId && candidate.kind !== "cloud" && candidate.id !== STANDALONE_WORKSPACE_ID)
			: undefined;
		const rows = keptArtifactRows(set, project?.id);
		if (rows.length === 0) continue;
		const groupId = project ? sessionUiKey(project.id) : NO_PROJECT_GROUP_ID;
		let index = out.findIndex((group) => group.id === groupId);
		if (index === -1) {
			index = out.push({ id: groupId, name: project?.name ?? noProjectName, isScratchpad: false, cloud: false, rows: [] }) - 1;
		} else if (!touched.has(index)) {
			out[index] = { ...out[index], rows: [...out[index].rows] };
		}
		touched.add(index);
		out[index].rows.push(...rows);
	}
	for (const index of touched) out[index].rows.sort(newestFirst);
	return out.sort((left, right) => newestFirst(left.rows[0], right.rows[0]));
}

function keptArtifactRows(set: KeptArtifactSet, projectId: string | undefined): ArtifactRow[] {
	const files = [...set.artifactFiles].sort(
		(a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.path.localeCompare(b.path),
	);
	return deliverableArtifacts(files).map((artifact): ArtifactRow => ({
		...(artifact.id ? { id: artifact.id } : {}),
		path: artifact.path,
		...(artifact.previousPaths?.length ? { previousPaths: artifact.previousPaths } : {}),
		name: artifact.name,
		kind: artifact.kind,
		previewUrl: artifact.previewUrl,
		inlineUrl: artifact.inlineUrl,
		rawUrl: artifact.rawUrl,
		updatedAt: artifact.updatedAt,
		size: artifact.size,
		sessionId: set.sessionId,
		sessionTitle: set.title,
		...(projectId ? { projectId } : {}),
		...(artifact.registered ? { registered: true } : {}),
		bundle: artifact.bundle,
		...(artifact.shareUrl ? { shareUrl: artifact.shareUrl } : {}),
		...(artifact.shareUrl && artifact.shareAccess ? { shareAccess: artifact.shareAccess } : {}),
		archived: true,
		kept: set.sessionDeleted ? "session-deleted" : "project-removed",
	}));
}

/**
 * What a card says after its name: the machine it is on, whose it is, and why
 * it is view only. An archived session's files stay listed, and so do those
 * of a deleted session or removed project that were kept. Without a place or
 * owner, that part is left out.
 */
export function artifactContext(t: TFunction, row: Pick<ArtifactRow, "archived" | "kept">, placeName: string, owner?: ArtifactOwner): string {
	const reason = row.kept === "session-deleted"
		? t("artifacts.deletedSession")
		: row.kept === "project-removed" ? t("artifacts.removedProject") : row.archived ? t("artifacts.archivedSession") : "";
	return [placeName, owner ? t(`artifacts.owner.${owner}`) : "", reason].filter(Boolean).join(" · ");
}

/** Total artifacts across groups, for the sidebar badge. */
export function artifactCount(groups: readonly ArtifactGroup[]): number {
	return groups.reduce((total, group) => total + group.rows.length, 0);
}

/** Where an artifact lives: written on this machine, on one remote host, or in a cloud session. */
export type ArtifactLocation = "local" | "cloud" | `host:${string}`;

/** The location of one remote host's artifacts. */
export function hostArtifactLocation(hostId: string): ArtifactLocation {
	return `host:${hostId}`;
}

/** The file type the Artifacts page filters by; pages, Markdown, PDFs and other files are documents. */
export type ArtifactType = "image" | "video" | "document";

export const ARTIFACT_TYPES: readonly ArtifactType[] = ["image", "video", "document"];

/** An artifact's file type, from its extension. */
export function artifactType(row: Pick<ArtifactRow, "path">): ArtifactType {
	const media = fileMediaKind(row.path);
	if (media === "image" || isSvgPath(row.path)) return "image";
	if (media === "video") return "video";
	return "document";
}

/** Where a row lives: a cloud session (a Cloud project's rows always are), a remote host, or this computer. */
export function artifactLocation(row: Pick<ArtifactRow, "cloud" | "hostId">, group: Pick<ArtifactGroup, "cloud">): ArtifactLocation {
	if (group.cloud || row.cloud) return "cloud";
	return row.hostId ? hostArtifactLocation(row.hostId) : "local";
}

/**
 * What the Artifacts page shows. Each list keeps the rows matching any of its
 * values; an empty or missing list keeps every row. The lists narrow together.
 */
export type ArtifactFilters = {
	query: string;
	projectIds?: readonly string[];
	/** Undefined for every location. */
	location?: ArtifactLocation;
	types?: readonly ArtifactType[];
	sharings?: readonly ArtifactSharing[];
	/** Undefined for anyone's. */
	owner?: ArtifactOwner;
	/** The control-plane user ID that owner compares a cloud session's creator with. */
	cloudUserId?: string;
	/** Keys (savedArtifactKey) of the only rows to keep, for the Pinned filter; undefined keeps every row. */
	onlyKeys?: ReadonlySet<string>;
};

/** Whether an artifact is this person's ("mine") or someone else's they can see ("shared"). */
export type ArtifactOwner = "mine" | "shared";

export const ARTIFACT_OWNERS: readonly ArtifactOwner[] = ["mine", "shared"];

/**
 * Whose an artifact is. A file on this machine or a remote host is this
 * person's; a cloud session's belongs to whoever started it. A session with
 * no creator on record, or one read before this person's control-plane ID is
 * known, counts as theirs, as canChangeSessionArtifacts first treats it. A
 * link someone else published is always shared.
 */
export function artifactOwner(row: Pick<ArtifactRow, "cloud" | "shared">, cloudUserId: string | undefined): ArtifactOwner {
	if (row.shared) return "shared";
	const creator = row.cloud?.createdByUserId;
	return creator && cloudUserId && creator !== cloudUserId ? "shared" : "mine";
}

/**
 * Whether an artifact has a public link ("public"), a private one, open only
 * to its owner and the people invited ("shared"), or none ("private").
 */
export type ArtifactSharing = "public" | "shared" | "private";

export const ARTIFACT_SHARINGS: readonly ArtifactSharing[] = ["public", "shared", "private"];

/**
 * Whether an artifact is known to be public, shared privately or not shared,
 * or undefined when it cannot be told. Only a local or remote-host session's
 * files carry their link (read from this computer's publish records: by the
 * daemon for a local file, by withHostShareLinks for a remote one); a cloud
 * session's file list says nothing about publishing, so its state is
 * unknown rather than "not shared". A published file is unknown too until the
 * link list says who its link opens for: until then, or when the list cannot
 * be read, it is neither called public nor counted as such.
 */
export function artifactSharing(row: Pick<ArtifactRow, "shareUrl" | "shareAccess" | "cloud" | "shared">): ArtifactSharing | undefined {
	if (row.shared) return row.shared.access === "restricted" ? "shared" : "public";
	if (row.shareUrl) return row.shareAccess === "restricted" ? "shared" : row.shareAccess === "anyone" ? "public" : undefined;
	return row.cloud ? undefined : "private";
}

/** Sets each published row's shareAccess from who its link opens for. */
export function withShareAccess(groups: readonly ArtifactGroup[], accessByUrl: ReadonlyMap<string, CloudShareAccess>): ArtifactGroup[] {
	if (accessByUrl.size === 0) return [...groups];
	return groups.map((group) => ({
		...group,
		rows: group.rows.map((row) => {
			const access = row.shareUrl ? accessByUrl.get(row.shareUrl) : undefined;
			return access ? { ...row, shareAccess: access } : row;
		}),
	}));
}

/**
 * The link this computer published one remote host's file to, by its
 * artifact ID and else by its path, as the local daemon matches its own
 * files. A remote daemon has no copy of the records, so its list carries no
 * link.
 */
export function findHostShareLink(
	links: readonly HostShareLink[],
	hostId: string,
	sessionId: string,
	artifact: { id?: string; path: string },
): HostShareLink | undefined {
	const ofSession = links.filter((link) => link.hostId === hostId && link.sessionId === sessionId);
	return (artifact.id ? ofSession.find((link) => link.artifactId === artifact.id) : undefined)
		?? ofSession.find((link) => !link.artifactId && link.path === artifact.path);
}

/** Sets the link of each remote-host row this computer published; see findHostShareLink. */
export function withHostShareLinks(groups: readonly ArtifactGroup[], links: readonly HostShareLink[]): ArtifactGroup[] {
	if (links.length === 0) return [...groups];
	return groups.map((group) => {
		const { hostId } = group;
		if (!hostId) return group;
		return {
			...group,
			rows: group.rows.map((row) => {
				const link = findHostShareLink(links, hostId, row.sessionId, row);
				return link ? { ...row, shareUrl: link.url, ...(link.access ? { shareAccess: link.access } : {}) } : row;
			}),
		};
	});
}

/**
 * Keeps groups matching the project filter, and rows matching the location,
 * type, sharing, owner and pinned filters whose project, file name or session
 * title contains the query. Groups left without rows are dropped.
 */
export function filterArtifactGroups(groups: readonly ArtifactGroup[], filters: ArtifactFilters, scratchpadName?: string): ArtifactGroup[] {
	const { location } = filters;
	const projectIds = filters.projectIds ?? [];
	const types = filters.types ?? [];
	const sharings = filters.sharings ?? [];
	const needle = filters.query.trim().toLocaleLowerCase();
	return groups
		.filter((group) => projectIds.length === 0 || projectIds.includes(group.id))
		.map((group) => {
			const groupMatches = !needle || group.name.toLocaleLowerCase().includes(needle)
				|| Boolean(group.isScratchpad && scratchpadName?.toLocaleLowerCase().includes(needle));
			return {
				...group,
				rows: group.rows.filter((row) =>
					(!location || artifactLocation(row, group) === location)
					&& (!filters.owner || artifactOwner(row, filters.cloudUserId) === filters.owner)
					&& (!filters.onlyKeys || filters.onlyKeys.has(savedArtifactKey(row)))
					&& (types.length === 0 || types.includes(artifactType(row)))
					&& (sharings.length === 0 || matchesSharing(sharings, artifactSharing(row)))
					&& (groupMatches
						|| row.name.toLocaleLowerCase().includes(needle)
						|| row.sessionTitle.toLocaleLowerCase().includes(needle)),
				),
			};
		})
		.filter((group) => group.rows.length > 0);
}

/**
 * How many artifacts each location holds under every other filter, for the
 * location chips; "all" counts every location together.
 */
export function artifactLocationCounts(groups: readonly ArtifactGroup[], filters: ArtifactFilters, scratchpadName?: string): ReadonlyMap<ArtifactLocation | "all", number> {
	const counts = new Map<ArtifactLocation | "all", number>([["all", 0]]);
	for (const group of filterArtifactGroups(groups, { ...filters, location: undefined }, scratchpadName)) {
		for (const row of group.rows) {
			const location = artifactLocation(row, group);
			counts.set(location, (counts.get(location) ?? 0) + 1);
			counts.set("all", (counts.get("all") ?? 0) + 1);
		}
	}
	return counts;
}

/** A sharing filter keeps only rows whose state is known and chosen. */
function matchesSharing(sharings: readonly ArtifactSharing[], sharing: ArtifactSharing | undefined): boolean {
	return sharing !== undefined && sharings.includes(sharing);
}

function newestFirst(left: Pick<ArtifactRow, "updatedAt">, right: Pick<ArtifactRow, "updatedAt">): number {
	return timeOf(right.updatedAt) - timeOf(left.updatedAt);
}

function timeOf(value: string): number {
	const time = Date.parse(value);
	return Number.isNaN(time) ? 0 : time;
}

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Loader2, Share } from "@/components/app-icons";
import {
	type CloudShareAccess,
	type CloudShareFile,
	type CloudShareGrants,
	type CloudShareInspection,
	type CloudShareInvite,
	type CloudShareLink,
	type CloudShareLinks,
	type CloudSharePageFiles,
	type CloudSharePublishResult,
	type HostShareLink,
	artifactShareUrl,
	isPrivateShare,
	isUnplayableShareVideo,
	MAX_SCANNED_PAGE,
	sameShareFingerprint,
} from "../../shared/cloud-share";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useTeamsEnabled } from "../hooks/useTeamsEnabled";
import { keptArtifactsQueryKey } from "../hooks/useKeptArtifacts";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { useSettings } from "../hooks/useSettings";
import { aoBridge } from "../lib/bridge";
import { useCloseWhenFrameFocused } from "./ui/menu-focus";
import { publishResultEvent } from "../lib/artifact-telemetry";
import type { ArtifactRow } from "../lib/artifacts";
import { useCloudSession } from "../lib/cloud-session";
import { clearSignInSource, noteSignInSource, noteUpgradeSource } from "../lib/cloud-telemetry";
import { captureRendererEvent } from "../lib/telemetry";
import { onArtifactLinksUnpublished, trackPublish } from "../lib/unpublish-artifacts";
import { cn } from "../lib/utils";
import { artifactCommentsKey, useArtifactCommentsStore, type LocalArtifactThread } from "../stores/artifact-comments-store";
import { useUiStore } from "../stores/ui-store";
import { artifactCommentsKind } from "./artifact-comments/ArtifactComments";
import { sharedArtifactLinkId } from "../../../../packages/shared/artifacts/shared-artifact-link";
import { goesAtPublish, onPublishedPage } from "../lib/published-revision";
import { carryLocalThreads, useCarryingThreads, type OnPublishedPage, type ServesPublished } from "./artifact-comments/carry-local-threads";
import { heldArtifactNoteIds } from "./chat/ArtifactNotesCards";
import { artifactCommentsQueryKey } from "./artifact-comments/useArtifactComments";
import { useCloudCp } from "../hooks/useCloudCp";
import { Switch } from "./ui/switch";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { shareAccessIcon } from "./ArtifactShareMark";
import { type ArtifactAudience, ArtifactGeneralAccess, accessName, accessSentence } from "./share/artifact/ArtifactGeneralAccess";
import { type ArtifactPerson, type ArtifactTeam, ArtifactPeopleList, teamRemovingKey } from "./share/artifact/ArtifactPeopleList";
import { type ArtifactRecipients, ArtifactRecipientField, dialogOverSharePopover } from "./share/artifact/ArtifactRecipientField";
import { LibraryPageFiles, LimitedVideoPageFiles, OutsidePageFiles, SkippedPageFiles } from "./share/artifact/SkippedPageFiles";
import { isPersonalWorkspace, workspaceDisplayName } from "./share/linkAccess";
import { Button } from "./ui/button";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

type Phase =
	| { kind: "loading" }
	| { kind: "signin" }
	| { kind: "unsupported" }
	| { kind: "notOwner" }
	| { kind: "limit"; limit: number }
	/** Before the first publish of a file on this computer: who it is for is set here, and Publish uploads it. */
	| { kind: "setup"; inspection: CloudShareInspection; links: CloudShareLinks; changed?: boolean; unpublished?: boolean }
	| { kind: "uploading"; access: CloudShareAccess; invited: number }
	| {
		kind: "published";
		share: CloudShareLink;
		/** Who the link is shared with (people, teams, workspaces), once read. */
		grants?: CloudShareGrants;
		/** Reading who the link is shared with failed: say so and offer to try again. */
		grantsError?: boolean;
		/** A concurrent invitation may leave a different grant for the same recipient. */
		verifyRemoved?: ReadonlySet<string>;
		checkingGrants?: boolean;
		inviting?: boolean;
		/** The file changed while it was being republished: say so, and offer its newest version. */
		changed?: boolean;
		unpublishing?: "confirm" | "busy";
		error?: string;
		/** The link was just made private: say what that does to people without an invite. */
		narrowed?: boolean;
		/** What publishing a page did with the files it uses: say what it left out. */
		pageFiles?: CloudSharePageFiles;
		/**
		 * The file changed since it was published to this link: Republish puts
		 * the newer version on it.
		 */
		republish?: { inspection: CloudShareInspection; links: CloudShareLinks };
	}
	| { kind: "unpublished" }
	/** unread: the file or the link list could not be read on opening, so nothing was published or changed. */
	| { kind: "error"; message: string; unread?: boolean };

const COPIED_MS = 2_000;
/** The largest page whose files are looked for, in MiB, as the popover says it. */
const MAX_SCANNED_PAGE_MIB = MAX_SCANNED_PAGE / (1 << 20);

/**
 * A publish still running. It outlives the popover: closing the popover
 * keeps it going, and reopening Publish on the file shows it again.
 */
interface PendingShare {
	result: Promise<CloudSharePublishResult>;
	links: CloudShareLinks;
	/** The active link this publish updates, for a republish. */
	share?: CloudShareLink;
	access: CloudShareAccess;
	invited: number;
}

const pendingShares = new Map<string, PendingShare>();
const pendingListeners = new Set<() => void>();

function setPending(key: string, pending: PendingShare | undefined): void {
	if (pending) pendingShares.set(key, pending);
	else pendingShares.delete(key);
	for (const listener of pendingListeners) listener();
}

function subscribePending(listener: () => void): () => void {
	pendingListeners.add(listener);
	return () => pendingListeners.delete(listener);
}

/** Whether a publish of the file is running, wherever it was started. */
function usePublishing(key: string): boolean {
	return useSyncExternalStore(subscribePending, () => pendingShares.has(key));
}

function pendingKey(baseUrl: string, file: Pick<CloudShareFile, "sessionId" | "path" | "hostId">): string {
	// A remote host's session ID can equal one on this computer.
	return JSON.stringify(file.hostId ? [baseUrl, file.sessionId, file.path, file.hostId] : [baseUrl, file.sessionId, file.path]);
}

/** The panel names a file without its extension: `report.html` is `report`. A dotfile keeps its name. */
export function publishTitle(name: string): string {
	return name.replace(/(?<=[^.])\.[^.]+$/, "");
}

/** An error's message, without the wrapper Electron puts around one thrown across IPC. */
function errorMessage(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, "");
}

/** Whether each control plane serves share links, as far as this run has found out. */
const shareAvailability = new Map<string, boolean>();
const shareAvailabilityChecks = new Map<string, Promise<boolean | null>>();

/**
 * Whether the control plane serves share links. Its share routes exist only
 * while its share flag is on; until the main process has checked, and when
 * they are off, Publish is not offered. The answer is kept for this run.
 */
export function useShareAvailable(): boolean {
	return useShareAvailability() === true;
}

/** useShareAvailable's answer, null when the control plane could not be reached, or undefined until it is checked. */
function useShareAvailability(): boolean | null | undefined {
	const { baseUrl } = useShareAccess();
	const [available, setAvailable] = useState<boolean | null | undefined>(() => shareAvailability.get(baseUrl));
	useEffect(() => {
		if (!baseUrl) return setAvailable(false);
		const known = shareAvailability.get(baseUrl);
		if (known !== undefined) return setAvailable(known);
		setAvailable(undefined);
		let cancelled = false;
		let check = shareAvailabilityChecks.get(baseUrl);
		if (!check) {
			check = aoBridge.cloudShare.available(baseUrl).catch(() => null);
			shareAvailabilityChecks.set(baseUrl, check);
		}
		void check.then((result) => {
			// An unreachable control plane is asked again next time.
			if (result === null) shareAvailabilityChecks.delete(baseUrl);
			else shareAvailability.set(baseUrl, result);
			// A link list read meanwhile already answered.
			if (!cancelled) setAvailable(shareAvailability.get(baseUrl) ?? result);
		});
		return () => {
			cancelled = true;
		};
	}, [baseUrl]);
	useEffect(() => subscribeShareLinks(() => {
		if (shareAvailability.get(baseUrl)) setAvailable(true);
	}), [baseUrl]);
	return available;
}

/**
 * Bumped when a panel publishes, unpublishes or changes who a link opens for,
 * so useReconciledShareLinks reads the link list again and a cached list read
 * before the change is no longer used.
 */
let shareLinksRevision = 0;
const shareLinksListeners = new Set<() => void>();
function shareLinksChanged(): void {
	shareLinksRevision += 1;
	for (const listener of shareLinksListeners) listener();
}
function subscribeShareLinks(listener: () => void): () => void {
	shareLinksListeners.add(listener);
	return () => shareLinksListeners.delete(listener);
}
// A delete that unpublished links changed the list as much as this panel does.
onArtifactLinksUnpublished(shareLinksChanged);

/**
 * Whose link list: the control plane and the signed-in account. A list holds
 * one account's links and plan, so it is never read for another.
 */
export interface ShareScope {
	baseUrl: string;
	/** The signed-in user's ID; empty while signed out. */
	account: string;
}

function scopeKey(scope: ShareScope): string {
	return JSON.stringify([scope.baseUrl, scope.account]);
}

/** The last link list read for each scope, the revision it was read at, and when. */
interface CachedShareLinks {
	links: CloudShareLinks;
	revision: number;
	at: number;
}
const shareLinksCache = new Map<string, CachedShareLinks>();
/** Reads under way, one per scope and revision, shared by every caller. */
const shareLinksReads = new Map<string, Promise<CloudShareLinks>>();
/** How long a list read lets the panel open without waiting for another. */
const SHARE_LINKS_FRESH_MS = 5 * 60_000;

/**
 * Reads the person's link list. Callers asking at the same time share one
 * request, and the answer is kept for the panel to open on at once. The main
 * process also brings this computer's publish records up to date with it.
 */
function readShareLinks(scope: ShareScope): Promise<CloudShareLinks> {
	const revision = shareLinksRevision;
	const cacheKey = scopeKey(scope);
	const key = JSON.stringify([cacheKey, revision]);
	let read = shareLinksReads.get(key);
	if (!read) {
		read = aoBridge.cloudShare.list(scope.baseUrl)
			.then((links) => {
				// A read started before a change never replaces one started after
				// it, and one started for an account no longer signed in is not kept.
				const cached = shareLinksCache.get(cacheKey);
				if (shareLinksReads.get(key) === read && (!cached || cached.revision <= revision)) {
					shareLinksCache.set(cacheKey, { links, revision, at: Date.now() });
				}
				// A list that answered proves the links are served, whatever an earlier check met.
				shareAvailability.set(scope.baseUrl, true);
				for (const listener of shareLinksListeners) listener();
				return links;
			})
			.finally(() => {
				if (shareLinksReads.get(key) === read) shareLinksReads.delete(key);
			});
		shareLinksReads.set(key, read);
	}
	return read;
}

/** The list last read for this scope, while no change was made since and it is recent; else undefined. */
function freshShareLinks(scope: ShareScope): CloudShareLinks | undefined {
	const cached = shareLinksCache.get(scopeKey(scope));
	if (!cached || cached.revision !== shareLinksRevision || Date.now() - cached.at > SHARE_LINKS_FRESH_MS) return undefined;
	return cached.links;
}

/** The scope the caches were last used for. */
let lastShareScope: string | undefined;

/**
 * Forgets every cached and in-flight link list when the signed-in account or
 * the control plane changes (sign-out included), and has every surface read
 * the list again for the new one.
 */
function noteShareScope(scope: ShareScope): void {
	const key = scopeKey(scope);
	if (lastShareScope === key) return;
	const switched = lastShareScope !== undefined;
	lastShareScope = key;
	if (!switched) return;
	shareLinksCache.clear();
	shareLinksReads.clear();
	shareLinksChanged();
}

/** Forgets every cached link list; for tests. */
export function resetShareCachesForTests(): void {
	shareLinksCache.clear();
	shareLinksReads.clear();
	lastShareScope = undefined;
}

/** Who each active link opens for, by the URL a published artifact carries as its shareUrl. */
export type ShareAccessByUrl = ReadonlyMap<string, CloudShareAccess>;

const NO_SHARE_ACCESS: ShareAccessByUrl = new Map();
/** One map per list read, so a surface re-renders only when the list changes. */
const accessByList = new WeakMap<CloudShareLinks, ShareAccessByUrl>();
function shareAccessOf(links: CloudShareLinks): ShareAccessByUrl {
	let access = accessByList.get(links);
	if (!access) {
		access = new Map(links.shares
			.filter((share) => !share.revokedAt)
			.map((share): [string, CloudShareAccess] => [artifactShareUrl(share), isPrivateShare(share) ? "restricted" : "anyone"]));
		accessByList.set(links, access);
	}
	return access;
}

/** A store subscription that listens to nothing, for a surface that is off. */
function subscribeNothing(): () => void {
	return () => undefined;
}

/** Link-list reads that have already had the artifact list read again after them. */
const reconciledReads = new WeakSet<Promise<CloudShareLinks>>();

/**
 * How long a list that was read and reconciled is taken as is. Within it, a
 * surface that mounts again (the composer's artifact picker, Cmd+K) neither
 * reads the list nor has the artifact lists read again.
 */
const RECONCILED_FRESH_MS = 60_000;
/** Link lists the artifact lists were read again after. */
const reconciledLists = new WeakSet<CloudShareLinks>();

/** Whether this scope's cached list was reconciled under a minute ago, with no link changed since. */
function recentlyReconciled(scope: ShareScope): boolean {
	const cached = shareLinksCache.get(scopeKey(scope));
	return Boolean(cached && cached.revision === shareLinksRevision && Date.now() - cached.at < RECONCILED_FRESH_MS && reconciledLists.has(cached.links));
}

/**
 * Brings this computer's publish records up to date with the person's link
 * list, then reads the artifact list again. Records from before links were
 * kept with their URL name only the link's ID, and a link unpublished
 * elsewhere keeps its URL until the list says otherwise; the daemon serves
 * each artifact's shareUrl from those records, so until they are reconciled
 * a published file reads as not shared, or an unpublished one as public.
 * Runs once per mount, again when sign-in or the control plane changes, and
 * again after a panel changes a link; surfaces mounted together share one
 * read. Returns who each link opens for, so a private link is not marked
 * public: the last list read, and empty until one is.
 */
export function useReconciledShareLinks(enabled = true): ShareAccessByUrl {
	const available = useShareAvailable();
	const { signedIn, scope } = useShareAccess();
	const queryClient = useQueryClient();
	// Off, the snapshot is still read (fresh each render) but no change re-renders the caller.
	const subscribe = enabled ? subscribeShareLinks : subscribeNothing;
	const revision = useSyncExternalStore(subscribe, () => shareLinksRevision);
	const cached = useSyncExternalStore(subscribe, () => shareLinksCache.get(scopeKey(scope)));
	useEffect(() => {
		if (!enabled || !available || !signedIn) return;
		if (recentlyReconciled(scope)) return;
		const read = readShareLinks(scope);
		if (reconciledReads.has(read)) return;
		reconciledReads.add(read);
		read
			.then((links) => Promise.all([
				queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost() }),
				queryClient.invalidateQueries({ queryKey: keptArtifactsQueryKey }),
				queryClient.invalidateQueries({ queryKey: HOST_SHARE_LINKS_KEY }),
			]).then(() => reconciledLists.add(links)))
			// Offline or signed out: the records stay as they are until the next list.
			.catch(() => undefined);
	}, [enabled, available, signedIn, scope, queryClient, revision]);
	return available && signedIn && cached ? shareAccessOf(cached.links) : NO_SHARE_ACCESS;
}

const HOST_SHARE_LINKS_KEY = ["host-share-links"] as const;
const NO_HOST_SHARE_LINKS: readonly HostShareLink[] = [];

/**
 * The links this computer published remote hosts' files to, for the files'
 * Published marks: a remote daemon has no copy of the records, so its list
 * carries no link. Read again whenever a panel changes a link.
 */
export function useHostShareLinks(enabled = true): readonly HostShareLink[] {
	const available = useShareAvailable();
	const { baseUrl, signedIn } = useShareAccess();
	const revision = useSyncExternalStore(enabled ? subscribeShareLinks : subscribeNothing, () => shareLinksRevision);
	const query = useQuery({
		queryKey: [...HOST_SHARE_LINKS_KEY, baseUrl, revision],
		queryFn: () => aoBridge.cloudShare.hostLinks(baseUrl),
		enabled: enabled && Boolean(available) && signedIn,
		subscribed: enabled,
		staleTime: 60_000,
	});
	return available && signedIn ? query.data ?? NO_HOST_SHARE_LINKS : NO_HOST_SHARE_LINKS;
}

/** The control plane URL and whether the person is signed in to share. */
export function useShareAccess(): { baseUrl: string; signedIn: boolean; scope: ShareScope } {
	const { settings } = useSettings();
	const { status, session } = useCloudSession();
	const baseUrl = settings?.cloudControlPlaneUrl ?? "";
	const signedIn = status === "authenticated" && baseUrl !== "";
	const account = signedIn ? session?.user.id ?? "" : "";
	// While the session is still loading, nothing changed yet.
	const known = status !== "loading";
	useEffect(() => {
		if (known) noteShareScope({ baseUrl, account });
	}, [known, baseUrl, account]);
	const scope = useMemo(() => ({ baseUrl, account }), [baseUrl, account]);
	return { baseUrl, signedIn, scope };
}

/**
 * The file an artifact is shared as, or undefined where the person cannot
 * share it: only the person who started a cloud session publishes its files,
 * and not once they are shared. A Scratchpad file belongs to the Scratchpad
 * workspace, as in the session view.
 */
export function useArtifactShareFile(artifact: Pick<ArtifactRow, "id" | "cloud" | "hostId" | "sessionId" | "path" | "projectId" | "sha256" | "shared"> | null): Omit<CloudShareFile, "baseUrl" | "shareId"> | undefined {
	const cloudUserId = useCloudMeUserId(Boolean(artifact?.cloud));
	// Someone else's link is theirs to share; it has no file here.
	if (!artifact || artifact.shared) return undefined;
	// The artifact's ID survives a rename, so the renamed file finds its link.
	const artifactId = artifact.id ? { artifactId: artifact.id } : {};
	if (artifact.cloud) {
		const owner = Boolean(cloudUserId) && artifact.cloud.createdByUserId === cloudUserId;
		if (artifact.cloud.shared || !owner) return undefined;
		// Its listed SHA-256 names the version: publishing needs no other read.
		const version = artifact.sha256 ? { fingerprint: artifact.sha256 } : {};
		return { source: "cloud", orgId: artifact.cloud.orgId, sessionId: artifact.sessionId, path: artifact.path, projectId: "", ...artifactId, ...version };
	}
	const projectId = artifact.projectId ?? STANDALONE_WORKSPACE_ID;
	// A remote host's file is downloaded from the host through its proxy, then uploaded from here.
	if (artifact.hostId) return { source: "host", hostId: artifact.hostId, sessionId: artifact.sessionId, path: artifact.path, projectId, ...artifactId };
	return { sessionId: artifact.sessionId, path: artifact.path, projectId, ...artifactId };
}

const POPOVER_CLASS = "w-[min(22rem,90vw)] p-4";
/** How long after a menu opens the panel focus may still leave it as the menu finishes closing. */
const MENU_HANDOFF_MS = 400;
/** The most people one request may share a link with; a link holds more, added later. */
export const MAX_INVITES_PER_REQUEST = 50;

/** One batch shared by its picks. Only dispatched requests need reconciliation. */
type PendingInvite = { dispatched?: Promise<boolean> };

function grantState(shareId: string) {
	return { shareId, revision: 0, tail: Promise.resolve(true), pending: new Map<string, PendingInvite>(), verified: undefined as Map<string, string> | undefined };
}

// The next queued batch may start before React renders the preceding response.
function recipientIds(grants: CloudShareGrants) {
	const ids = new Map<string, string>();
	for (const person of grants.people) ids.set(person.email.trim().toLowerCase(), person.id);
	for (const team of grants.teams) {
		if (team.teamId) ids.set(teamRemovingKey({ teamId: team.teamId }), team.id);
	}
	return ids;
}

/** What a failed change of who the link is shared with says. */
type GrantFailure = "artifacts.share.people.inviteFailed" | "artifacts.share.people.removeFailed" | "artifacts.share.people.teamsFailed" | "artifacts.share.access.changeFailed";

/**
 * The publish panel a menu's Publish or Unpublish item opens, anchored to the
 * menu's trigger. Unpublish opens on its confirmation and never publishes.
 */
export function ShareArtifactMenuPopover({ file, name, revision, open, onOpenChange, intent = "publish", children }: {
	file: Omit<CloudShareFile, "baseUrl" | "shareId">;
	name: string;
	/** The file's last change as it is listed, e.g. its updatedAt. */
	revision?: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	intent?: "publish" | "unpublish";
	children: ReactElement;
}) {
	useCloseWhenFrameFocused(open, () => onOpenChange(false));
	const anchorRef = useRef<HTMLDivElement>(null);
	const openedAt = useRef(0);
	useEffect(() => {
		if (open) openedAt.current = performance.now();
	}, [open]);
	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			<PopoverAnchor asChild ref={anchorRef}>{children}</PopoverAnchor>
			<PopoverContent
				align="end"
				className={POPOVER_CLASS}
				data-browser-native-overlay="true"
				// The menu that opened this panel hands focus back as it finishes
				// closing, a frame after the panel took it; that is not the person
				// leaving. Only that is ignored: focus going to the menu's own
				// trigger, or anywhere just after opening. Tabbing away later,
				// Escape, a click outside and a click in a preview still close it.
				onFocusOutside={(event) => {
					const target = event.target instanceof Node ? event.target : null;
					const justOpened = performance.now() - openedAt.current < MENU_HANDOFF_MS;
					if (justOpened || (target && anchorRef.current?.contains(target))) event.preventDefault();
				}}
				// New team, opened from the panel, is a dialog outside it.
				onInteractOutside={(event) => {
					if (dialogOverSharePopover()) event.preventDefault();
				}}
			>
				{open ? <SharePanel file={file} name={name} onClose={() => onOpenChange(false)} revision={revision} unpublishOnOpen={intent === "unpublish"} /> : null}
			</PopoverContent>
		</Popover>
	);
}

/** Whether the link serves an older version of the file, or its old name: Republish would update it. */
function linkOutdated(share: Pick<CloudShareLink, "name">, inspection: CloudShareInspection): boolean {
	return share.name !== inspection.name || Boolean(inspection.pageFilesChanged) ||
		Boolean(inspection.publishedFingerprint && !sameShareFingerprint(inspection.publishedFingerprint, inspection.fingerprint));
}

/** The file's active link, and whether the file changed since it was published to it. */
interface PublishedShare {
	share?: CloudShareLink;
	outdated: boolean;
	/** The check for this file has answered; false while it runs, signed out, or when it failed. */
	checked?: boolean;
}

/**
 * The file's active link as the toolbar shows it: Published, and whether the
 * file changed since (its newer content or its new name), which Republish
 * would put on the link. Read from this computer's publish record, the file's
 * size and modification time (a cloud file's SHA-256) and the link list,
 * cached when it was read moments ago: the file itself is never opened.
 * Checked again whenever `revision` changes.
 */
function usePublishedShare(file: CloudShareFile | null, scope: ShareScope, revision: string): PublishedShare {
	// Kept with the file and account it is for: a button reused for another
	// file, or after another account signs in, shows nothing published until
	// it is checked again, never the last one's link.
	const [state, setState] = useState<PublishedShare & { fileKey: string }>({ outdated: false, fileKey: "" });
	const fileKey = file ? JSON.stringify([file, scope.account]) : "";
	useEffect(() => {
		if (!file) return setState({ outdated: false, checked: false, fileKey });
		let cancelled = false;
		void (async (): Promise<PublishedShare & { unreadShareId?: string }> => {
			const inspection = await aoBridge.cloudShare.inspect(file);
			if (!inspection.shareId) return { outdated: false, checked: true };
			const links = freshShareLinks(scope) ?? await readShareLinks(scope).catch(() => undefined);
			if (!links) return { outdated: false, checked: false, unreadShareId: inspection.shareId };
			const share = links.shares.find((candidate) => candidate.id === inspection.shareId && !candidate.revokedAt);
			if (!share) return { outdated: false, checked: true };
			return { share, outdated: linkOutdated(share, inspection), checked: true };
		})()
			.catch((): PublishedShare & { unreadShareId?: string } => ({ outdated: false, checked: false }))
			.then(({ unreadShareId, ...result }) => {
				if (cancelled) return;
				// The list could not be read: a link it had for this file before still stands.
				setState((current) => unreadShareId && current.fileKey === fileKey && current.share?.id === unreadShareId ? current : { ...result, fileKey });
			});
		return () => {
			cancelled = true;
		};
	}, [fileKey, revision]); // eslint-disable-line react-hooks/exhaustive-deps
	return state.fileKey === fileKey ? state : { outdated: false, checked: false };
}

/**
 * The Publish button beside an open artifact's other actions. Clicking it
 * publishes the file, privately where links can be private, and opens a
 * popover anchored to it on the published link: invite people, choose who it
 * opens for, copy it or unpublish it. A file on this computer opens the
 * popover first, to choose who it is for, and its Publish there uploads it.
 * Once published, the button reads Published, with the same Publish icon: who
 * the link opens for is shown in the popover, not guessed at on the button.
 * Once the file changed since, it reads Republish with an amber dot, and one
 * click puts the newer version on the same link and opens the popover on it.
 * For a video the button is disabled and says why.
 */
export function ShareArtifactButton({ file, name, className, iconOnly = false, revision = "", published = false }: {
	file: Omit<CloudShareFile, "baseUrl" | "shareId">;
	name: string;
	className?: string;
	iconOnly?: boolean;
	/** The file's last change, e.g. its updatedAt: a new value checks again whether it needs Republish. */
	revision?: string;
	/** Whether the artifact list has the file published: the label until the button's own check answers, and when it cannot. */
	published?: boolean;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	// Checked again when the panel changes the link and when it closes.
	const [checks, setChecks] = useState(0);
	const recheck = useCallback(() => setChecks((count) => count + 1), []);
	const availability = useShareAvailability();
	// Unreachable is not "not served": a file with a link still says so.
	const available = availability === true || (availability === null && published);
	const { baseUrl, signedIn, scope } = useShareAccess();
	// A video browsers cannot play is never published. Any other video is
	// offered: a control plane whose video CDN is off refuses it.
	const video = isUnplayableShareVideo(file.path);
	const publishing = usePublishing(pendingKey(baseUrl, file));
	const { share, outdated, checked } = usePublishedShare(available && signedIn && !video ? { ...file, baseUrl } : null, scope, `${revision}:${checks}:${publishing}`);
	// What the panel does on opening is fixed when it opens, so a check that
	// lands while it is open never starts a second publish.
	const [republishOnOpen, setRepublishOnOpen] = useState(false);
	const onOpenChange = (next: boolean) => {
		if (next) setRepublishOnOpen(outdated);
		else recheck();
		setOpen(next);
	};
	useCloseWhenFrameFocused(open, () => onOpenChange(false));
	const hasLink = Boolean(share) || (!checked && published);
	const label = publishing ? t("artifacts.share.publishing")
		: outdated ? t("artifacts.share.republish")
		: hasLink ? t("artifacts.share.published")
		: t("artifacts.share.publish");
	const icon = publishing ? <Loader2 aria-hidden="true" className="size-icon-sm animate-spin motion-reduce:animate-none" />
		: <Share aria-hidden="true" className="size-icon-sm" />;
	const amberDot = <span aria-hidden="true" className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-status-in-review ring-1 ring-background" data-share-outdated="" />;
	const panel = (
		<PopoverContent
			align="end"
			className={POPOVER_CLASS}
			data-browser-native-overlay="true"
			// New team, opened from the panel, is a dialog outside it.
			onInteractOutside={(event) => {
				if (dialogOverSharePopover()) event.preventDefault();
			}}
		>
			{open ? <SharePanel alreadyPublished={hasLink} file={file} name={name} onClose={() => onOpenChange(false)} onChanged={recheck} republishOnOpen={republishOnOpen} revision={revision} /> : null}
		</PopoverContent>
	);
	// Not offered where the control plane does not serve share links.
	if (!available) return null;
	if (video) {
		return (
			<Tooltip>
				<TooltipTrigger asChild>
					<span className="inline-flex" tabIndex={0}>
						<Button aria-label={`${label}: ${name}`} className={className} disabled size={iconOnly ? "icon-sm" : "sm"} type="button" variant="quiet">
							{icon}
							{iconOnly ? null : label}
						</Button>
					</span>
				</TooltipTrigger>
				<TooltipContent side="bottom">{t("artifacts.share.videoFormat")}</TooltipContent>
			</Tooltip>
		);
	}
	const button = (
		<Button
			aria-label={`${label}: ${name}`}
			// Muted like the header's other actions, bright while hovered, and pressed while open.
			className={cn(outdated && "relative", className)}
			size={iconOnly ? "icon-sm" : "sm"}
			type="button"
			variant="quiet"
		>
			{icon}
			{iconOnly ? null : label}
			{outdated && !publishing ? amberDot : null}
		</Button>
	);
	const popoverTrigger = <PopoverTrigger asChild>{button}</PopoverTrigger>;
	// Closing the popover mid-publish keeps the publish going; only Cancel stops it.
	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			{iconOnly || (outdated && !publishing) ? (
				<Tooltip>
					<TooltipTrigger asChild>{popoverTrigger}</TooltipTrigger>
					<TooltipContent side="bottom">{outdated && !publishing ? t("artifacts.share.republishHint") : label}</TooltipContent>
				</Tooltip>
			) : popoverTrigger}
			{panel}
		</Popover>
	);
}

function SharePanel({
	file,
	name,
	revision,
	onClose,
	onChanged,
	republishOnOpen = false,
	unpublishOnOpen = false,
	alreadyPublished = false,
}: {
	file: Omit<CloudShareFile, "baseUrl" | "shareId">;
	name: string;
	/** The file's last change as it is listed, e.g. its updatedAt: which comment threads were written on it. */
	revision?: string;
	onClose: () => void;
	/** The file had an active link when Publish was clicked, as its button showed. */
	alreadyPublished?: boolean;
	/** The link changed: published, republished, unpublished or its access. */
	onChanged?: () => void;
	/** Opened from Republish: put the newer version on the link at once. */
	republishOnOpen?: boolean;
	/** Opened from Unpublish: ask to unpublish the file's link, and close once it is done or cancelled. */
	unpublishOnOpen?: boolean;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	/**
	 * Reads the artifact list again after a publish or an unpublish: the daemon
	 * serves each artifact's shareUrl from the publish records this panel changed.
	 */
	const refreshArtifacts = () => {
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost() });
		// Kept artifacts get their shareUrl from their own list.
		void queryClient.invalidateQueries({ queryKey: keptArtifactsQueryKey });
		shareLinksChanged();
	};
	const { baseUrl, signedIn, scope } = useShareAccess();
	const owner = useCloudSession().session?.user;
	const openSettings = useUiStore((state) => state.openGlobalSettings);
	const [phase, setPhase] = useState<Phase>({ kind: "loading" });
	const [copied, setCopied] = useState(false);
	// Links may be private here; known once the link list is read.
	const [privateLinks, setPrivateLinks] = useState(false);
	// Who a file on this computer is for, set before its Publish uploads it.
	const [stagedAccess, setStagedAccess] = useState<CloudShareAccess>("restricted");
	// The threads left on the file before it was published: kept on the new link unless chosen otherwise, or left here.
	const threadsKey = artifactCommentsKey(file.sessionId, file.path, file.hostId, file.artifactId);
	// A published page that shows no comments (a PDF's) is offered none: they would be lost from sight.
	const pageTakesThreads = artifactCommentsKind(file.path) !== null;
	// The file's views find a link's threads by its page: threads moved to a link they cannot name would vanish from them.
	const viewsReadThreads = (share: Pick<CloudShareLink, "slug" | "viewerUrl">) => Boolean(share.viewerUrl) && sharedArtifactLinkId(share.viewerUrl!) === share.slug;
	const keptThreads = useArtifactCommentsStore((state) => (pageTakesThreads ? state.pending[threadsKey]?.threads : undefined));
	const confirming = useArtifactCommentsStore((state) => state.confirming);
	const openThreads = keptThreads?.filter((thread) => !thread.resolvedAt && !confirming.includes(thread.id)) ?? [];
	const goingAtPublish = (inspection: CloudShareInspection) => openThreads.filter((thread) => goesAtPublish(thread, inspection.fingerprint, file, revision));
	const [keepThreads, setKeepThreads] = useState(true);
	const movingThreads = useCarryingThreads(threadsKey);
	const { client: cloudClient, baseUrl: cloudBaseUrl, userId: cloudUserId } = useCloudCp();
	const [staged, setStaged] = useState<string[]>([]);
	// Adding past what one publish can share the link with: said under the field.
	const [stagedOver, setStagedOver] = useState(false);
	// On a team workspace: the teams a file on this computer is shared with
	// once its Publish has made the link.
	const [stagedTeams, setStagedTeams] = useState<ArtifactTeam[]>([]);
	const recipientInput = useRef<HTMLInputElement>(null);
	const [removing, setRemoving] = useState<ReadonlySet<string>>(() => new Set());
	const [changingAccess, setChangingAccess] = useState(false);
	// Teams and workspaces are for a team workspace on a paid Cloud plan, as
	// session sharing offers them; anyone else shares with people by email,
	// or by a private or public link.
	const teamsBuild = useTeamsEnabled();
	// The workspace whose people the share field suggests, as session sharing's does.
	const { org } = useCloudOrg(signedIn);
	const teamWorkspace = teamsBuild && org && !isPersonalWorkspace(org) ? org : undefined;
	const workspaceName = workspaceDisplayName(teamWorkspace?.displayName) ?? t("artifacts.share.access.yourWorkspace");
	const shareFile = { ...file, baseUrl };
	const key = pendingKey(baseUrl, file);
	// A cloud session's file is already in the bucket: the click publishes it.
	// A file on this computer, or one downloaded from a remote host, is
	// uploaded by the popover's own Publish.
	const onThisComputer = file.source !== "cloud";
	// Publish funnel telemetry: enums only, never the file's name, path, link
	// or the people invited. Opening the panel is the Publish click, once per
	// panel; Unpublish opens it on its confirmation instead.
	const clickSent = useRef(false);
	useEffect(() => {
		if (clickSent.current || unpublishOnOpen) return;
		clickSent.current = true;
		void captureRendererEvent("ao.artifacts.publish_clicked", { already_published: alreadyPublished, signed_in: signedIn });
	}, []); // eslint-disable-line react-hooks/exhaustive-deps
	// The sign-in prompt and a refusal the panel opens on count once per
	// panel: it is decided again when the session or a fresher list arrives.
	// A refusal on open is publish_blocked, not publish_failed: nothing was
	// attempted. Unpublish's confirmation is not a publish, so it is not blocked.
	const reported = useRef(new Set<string>());
	const reportOnce = (key: string, send: () => void) => {
		if (reported.current.has(key)) return;
		reported.current.add(key);
		send();
	};
	const showSignIn = (reason: "signed_out" | "session_expired") => {
		reportOnce("sign_in", () => void captureRendererEvent("ao.artifacts.sign_in_prompt_shown", { reason }));
		setPhase({ kind: "signin" });
	};
	const blockedOnOpen = (reason: "limit" | "unsupported", isRepublish: boolean) => {
		if (unpublishOnOpen) return;
		reportOnce("blocked", () => void captureRendererEvent("ao.artifacts.publish_blocked", { reason, is_republish: isRepublish }));
	};
	// A sign-in started here is reported as Publish's (cloud_signed_in's
	// source), unless the panel closes before it finishes.
	const signInNoted = useRef(false);
	useEffect(() => () => {
		if (signInNoted.current) clearSignInSource("artifact_publish");
	}, []);
	const signIn = () => {
		void captureRendererEvent("ao.artifacts.sign_in_clicked");
		noteSignInSource("artifact_publish");
		signInNoted.current = true;
		void aoBridge.cloud.signIn();
	};

	const grantChanges = useRef(grantState(""));
	// Every action taken in the panel (publish, unpublish, access, people)
	// takes the next number. The refresh behind an opening from a cached list
	// only applies while none started since: it never overwrites what an
	// action's answer put in the panel, such as a publish's newer version.
	const actions = useRef(0);
	const startAction = () => {
		actions.current += 1;
	};
	const loadGrants = (shareId: string) => {
		const changes = grantChanges.current;
		if (changes.shareId !== shareId) return;
		const revision = ++changes.revision;
		changes.verified = undefined;
		setPhase((current) => current.kind === "published" && current.share.id === shareId ? { ...current, checkingGrants: true, grantsError: undefined } : current);
		void aoBridge.cloudShare.grants(baseUrl, shareId)
			.then((grants) => {
				if (changes !== grantChanges.current || revision !== changes.revision) return;
				const verified = recipientIds(grants);
				changes.verified = verified;
				setPhase((current) => current.kind === "published" && current.share.id === shareId && revision === changes.revision
					? {
						...current, grants, checkingGrants: false, grantsError: undefined,
						verifyRemoved: new Set([...current.verifyRemoved ?? []].filter((key) => verified.has(key))),
					} : current);
			})
			.catch(() => setPhase((current) => current.kind === "published" && current.share.id === shareId && revision === changes.revision
				? { ...current, checkingGrants: false, grantsError: true } : current));
	};
	const showPublished = (share: CloudShareLink, canInvite: boolean, extra: Partial<Extract<Phase, { kind: "published" }>> = {}) => {
		if (grantChanges.current.shareId !== share.id) {
			setRemoving(new Set());
			grantChanges.current = grantState(share.id);
		}
		setPhase({ kind: "published", share, ...extra });
		// Who it is shared with; listed when it answers.
		// A team workspace's link can be shared with its teams even when public.
		if (canInvite || isPrivateShare(share) || share.grantCount || teamWorkspace) loadGrants(share.id);
	};

	// Shows how a publish ended. Its own refusal is shown as it came, not
	// worked out again from the link list. A republish names its link: a file
	// that changed under it stays on that link.
	const settle = (result: CloudSharePublishResult, links: CloudShareLinks, share?: CloudShareLink) => {
		switch (result.status) {
			case "published":
				setStaged([]);
				setStagedTeams([]);
				showPublished(result.share, links.privateLinks, result.pageFiles ? { pageFiles: result.pageFiles } : {});
				onChanged?.();
				refreshArtifacts();
				return;
			case "cancelled":
				// Back to the file, waiting for Publish: opening it again would only redo the upload just stopped.
				return load({ publishNow: false });
			case "limit":
				return setPhase({ kind: "limit", limit: links.limit });
			case "changed":
				if (share) return showPublished(share, links.privateLinks, { republish: { inspection: result.inspection, links }, changed: true });
				return setPhase({ kind: "setup", inspection: result.inspection, links, changed: true });
			case "unsupported":
				return setPhase({ kind: "unsupported" });
			case "not_owner":
				return setPhase({ kind: "notOwner" });
			case "signed_out":
				return showSignIn("session_expired");
			case "error":
				return setPhase({ kind: "error", message: result.message });
		}
	};

	// Opening the panel is the Publish click. A cloud session's file is
	// published at once, privately where links can be private; a file on this
	// computer opens on its setup. publishNow false (after a cancel) waits too.
	const load = useCallback(({ publishNow = true }: { publishNow?: boolean } = {}) => {
		if (!signedIn) {
			showSignIn("signed_out");
			return () => undefined;
		}
		let cancelled = false;
		const pending = pendingShares.get(key);
		if (pending) {
			setPrivateLinks(pending.links.privateLinks);
			setPhase({ kind: "uploading", access: pending.access, invited: pending.invited });
			pending.result
				.then((result) => !cancelled && settle(result, pending.links, pending.share))
				.catch((error: unknown) => !cancelled && setPhase({ kind: "error", message: errorMessage(error) }));
			return () => {
				cancelled = true;
			};
		}
		setPhase({ kind: "loading" });
		// What decides the panel's first state: whether the file has an active
		// link, who it opens for, whether a new one fits the plan. A change in
		// any of these after opening on a cached list opens it again.
		const decisionKey = (inspection: CloudShareInspection, links: CloudShareLinks) => {
			const current = inspection.shareId ? links.shares.find((share) => share.id === inspection.shareId) : undefined;
			return JSON.stringify([
				links.privateLinks, links.unlimited, links.limit, links.used,
				current ? [current.revokedAt ?? null, current.access ?? null, current.name, current.grantCount ?? 0] : null,
				links.shares.some((share) => !share.revokedAt && share.name === inspection.name),
			]);
		};
		// shown: the list the panel was already decided on, when a fresher one
		// decides it again. The person's choices in it (who it is for, the
		// people added) are kept; only what the server says is updated.
		const decide = (inspection: CloudShareInspection, links: CloudShareLinks, publishNow: boolean, shown?: CloudShareLinks) => {
			setPrivateLinks(links.privateLinks);
			// The link this file was published to from here, while it is active.
			const current = inspection.shareId ? links.shares.find((share) => share.id === inspection.shareId && !share.revokedAt) : undefined;
			if (inspection.unsupported) {
				blockedOnOpen("unsupported", Boolean(current));
				return setPhase({ kind: "unsupported" });
			}
			if (current) {
				if (unpublishOnOpen) return showPublished(current, links.privateLinks, { unpublishing: "confirm" });
				// The link may still have the old content or the old filename.
				const outdated = linkOutdated(current, inspection);
				// The Republish click, like Publish, needs no second one.
				if (publishNow && republishOnOpen && outdated) return void publish(inspection, links, current);
				// Changed since: Republish is offered on the link, wherever the panel was opened.
				return showPublished(current, links.privateLinks, outdated ? { republish: { inspection, links } } : {});
			}
			// It was published from here, but its link is unpublished now,
			// usually from somewhere else. Publishing gives it a new link.
			const unpublished = Boolean(inspection.shareId);
			// A file with no active link of its name is most likely a new
			// document; the server decides for sure when it uploads.
			const likelyNew = !links.shares.some((share) => !share.revokedAt && share.name === inspection.name);
			if (!links.unlimited && likelyNew && links.used >= links.limit) {
				// No active link here, so this would be a new one.
				blockedOnOpen("limit", false);
				return setPhase({ kind: "limit", limit: links.limit });
			}
			// A cloud session's file is already in the bucket: it publishes at once.
			if (publishNow && !onThisComputer) return void publish(inspection, links);
			// The default for who it is for, unless the person may already have
			// chosen: a fresher list keeps their choice, unless whether links can
			// be private at all changed, which changes the choices offered.
			if (!shown || shown.privateLinks !== links.privateLinks) setStagedAccess(links.privateLinks ? "restricted" : "anyone");
			setPhase({ kind: "setup", inspection, links, unpublished });
		};
		// The inspection reads only this computer's record and the file's
		// metadata, so it is quick. The list read moments ago (by an artifacts
		// view or the open artifact) opens the panel at once; it is read again
		// behind it, and a different answer decides the panel again.
		const cached = freshShareLinks(scope);
		const openedRevision = shareLinksRevision;
		const openedActions = actions.current;
		Promise.all([aoBridge.cloudShare.inspect({ ...file, baseUrl }), cached ?? readShareLinks(scope)])
			.then(([inspection, links]) => {
				if (cancelled) return;
				decide(inspection, links, publishNow);
				if (!cached) return;
				void readShareLinks(scope)
					.then((fresh) => {
						// Any action started since, finished or not (a publish this opening
						// started, one whose answer was "changed", an access change), and any
						// change made elsewhere in the app: its answer settles the panel, and
						// this read predates it.
						if (cancelled || actions.current !== openedActions || pendingShares.has(key) || shareLinksRevision !== openedRevision || decisionKey(inspection, fresh) === decisionKey(inspection, links)) return;
						decide(inspection, fresh, false, links);
					})
					.catch(() => undefined);
			})
			.catch((error: unknown) => {
				if (!cancelled) setPhase({ kind: "error", message: errorMessage(error), unread: true });
			});
		return () => {
			cancelled = true;
		};
	}, [signedIn, baseUrl, scope.account, key, file.projectId]); // eslint-disable-line react-hooks/exhaustive-deps

	useEffect(() => load({ publishNow: !unpublishOnOpen }), [load]); // eslint-disable-line react-hooks/exhaustive-deps

	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), COPIED_MS);
		return () => clearTimeout(timer);
	}, [copied]);

	// With share, updates that active link in place: same URL, same slot, its
	// access and who it is shared with kept. A new link starts as set up here:
	// private and shared with nobody yet, unless the person chose otherwise.
	const publish = async (inspection: CloudShareInspection, links: CloudShareLinks, share?: CloudShareLink, startsWith?: { access: CloudShareAccess; emails: string[]; teamIds?: string[]; workspace?: boolean }) => {
		startAction();
		// Only where the setup showed the switch: a cloud file published at once keeps its threads here until moved.
		const going = new Set(startsWith && keepThreads ? goingAtPublish(inspection).map((thread) => thread.id) : []);
		const access = share ? (isPrivateShare(share) ? "restricted" : "anyone")
			: links.privateLinks ? startsWith?.access ?? "restricted" : "anyone";
		const emails = !share && links.privateLinks ? startsWith?.emails ?? [] : [];
		// The teams and workspace staged here: publishing shares the link with
		// people only, so they are added the moment it is live.
		const subjects: CloudShareInvite | undefined = !share && links.privateLinks && teamWorkspace && ((startsWith?.teamIds?.length ?? 0) > 0 || startsWith?.workspace)
			? { orgId: teamWorkspace.id, ...(startsWith?.teamIds?.length ? { teamIds: startsWith.teamIds } : {}), ...(startsWith?.workspace ? { workspace: true } : {}) }
			: undefined;
		const invited = share ? share.grantCount ?? 0 : emails.length + (subjects?.teamIds?.length ?? 0);
		setPhase({ kind: "uploading", access, invited });
		// The fingerprint ties the publish to what this popover showed. Access
		// is sent only where links can be private: an older control plane
		// refuses a field it does not know.
		const pending: PendingShare = {
			result: aoBridge.cloudShare.publish({
				...shareFile,
				fingerprint: inspection.fingerprint,
				shareId: share?.id,
				...(!share && links.privateLinks ? { access } : {}),
				...(emails.length > 0 ? { emails } : {}),
			}),
			links,
			share,
			access,
			invited,
		};
		setPending(key, pending);
		trackPublish(baseUrl, file, pending.result);
		try {
			const result = await pending.result;
			// Sent here, not in settle: this runs once per publish even if the panel closed meanwhile.
			void captureRendererEvent(...publishResultEvent(result, Boolean(share)));
			settle(result, links, share);
			if (result.status === "published" && subjects) void addSubjects(result.share.id, subjects, "artifacts.share.people.teamsFailed", true);
			if (result.status !== "published" || !viewsReadThreads(result.share)) return;
			const { sha256, slug } = result.share;
			const servesIt = async () => (await aoBridge.cloudShare.list(baseUrl)).shares.some((item) => item.slug === slug && !item.revokedAt && item.sha256 === sha256);
			// A republish takes along the threads that waited for this version, written before it or as it went.
			const goes = (thread: LocalArtifactThread) => (share ? thread.waitsFor === slug && goesAtPublish(thread, inspection.fingerprint, file, revision) : going.has(thread.id));
			if (useArtifactCommentsStore.getState().pending[threadsKey]?.threads?.some((thread) => !thread.resolvedAt && goes(thread))) void keepCommentThreads(slug, goes, undefined, servesIt);
		} catch (error) {
			void captureRendererEvent("ao.artifacts.publish_failed", { is_republish: Boolean(share), reason: "other" });
			setPhase({ kind: "error", message: errorMessage(error) });
		} finally {
			if (pendingShares.get(key) === pending) setPending(key, undefined);
		}
	};

	// Puts the file's open threads on its link, and says which did not make it, whole or in part.
	const keepCommentThreads = async (linkId: string, goes?: (thread: LocalArtifactThread) => boolean, onPage?: OnPublishedPage, servesIt?: ServesPublished) => {
		const { failed, partial } = await carryLocalThreads(cloudClient, linkId, threadsKey, t("artifactComments.local.pointComment"), goes, onPage, servesIt).catch(() => ({ failed: goes ? openThreads.filter(goes).length : openThreads.length, partial: 0 }));
		// The file shows its link's threads: read them again, with the ones just moved. A first read under way began before they moved.
		const queryKey = artifactCommentsQueryKey(cloudBaseUrl, cloudUserId, linkId);
		void queryClient.cancelQueries({ queryKey }).then(() => queryClient.invalidateQueries({ queryKey }));
		const [title, detail] = [
			...(failed > partial ? [t("artifacts.share.keepThreadsFailed", { count: failed - partial })] : []),
			...(partial > 0 ? [t("artifacts.share.keepThreadsPartly", { count: partial })] : []),
		];
		if (title) useUiStore.getState().showGlobalToast(title, detail, "error");
	};

	const unpublish = async (shown: Extract<Phase, { kind: "published" }>) => {
		startAction();
		setPhase({ ...shown, unpublishing: "busy" });
		try {
			await aoBridge.cloudShare.unpublish(baseUrl, shown.share.id);
			if (grantChanges.current.shareId === shown.share.id) grantChanges.current = grantState("");
			// Its link's threads went with it: so do their notes in the chat box.
			useArtifactCommentsStore.getState().dropSharedNotes(threadsKey, heldArtifactNoteIds(file.sessionId, file.hostId));
			void captureRendererEvent("ao.artifacts.unpublished");
			refreshArtifacts();
			onChanged?.();
			if (unpublishOnOpen) return onClose();
			setPhase({ kind: "unpublished" });
		} catch (error) {
			setPhase((current) => current.kind === "published" && current.share.id === shown.share.id
				? { ...current, unpublishing: undefined, error: t("artifacts.share.unpublishFailed", { message: errorMessage(error) }) }
				: current);
		}
	};

	const changeAccess = async (shown: Extract<Phase, { kind: "published" }>, access: CloudShareAccess): Promise<boolean> => {
		startAction();
		setChangingAccess(true);
		try {
			const share = await aoBridge.cloudShare.setAccess(baseUrl, shown.share.id, access);
			if (isPrivateShare(share) && !shown.grants) loadGrants(share.id);
			setPhase((current) => current.kind === "published" && current.share.id === share.id
				? { ...current, share: { ...current.share, ...share }, narrowed: !isPrivateShare(current.share) && access === "restricted", error: undefined }
				: current);
			onChanged?.();
			shareLinksChanged();
			return true;
		} catch (error) {
			setPhase((current) => current.kind === "published" ? { ...current, error: t("artifacts.share.access.changeFailed", { message: errorMessage(error) }) } : current);
			return false;
		} finally {
			setChangingAccess(false);
		}
	};

	// On a team workspace, Everyone at it is a private link shared with the
	// whole workspace; the other two choices stop sharing it with the workspace.
	const changeAudience = async (shown: Extract<Phase, { kind: "published" }>, next: ArtifactAudience) => {
		const access: CloudShareAccess = isPrivateShare(shown.share) ? "restricted" : "anyone";
		if (!teamWorkspace) {
			if (next !== "workspace") await changeAccess(shown, next);
			return;
		}
		if (next === "workspace") {
			if (access === "anyone" && !(await changeAccess(shown, "restricted"))) return;
			setChangingAccess(true);
			try {
				await addSubjects(shown.share.id, { orgId: teamWorkspace.id, workspace: true }, "artifacts.share.access.changeFailed");
			} finally {
				setChangingAccess(false);
			}
			return;
		}
		const grant = shown.grants?.workspaces.find((workspace) => workspace.orgId === teamWorkspace.id);
		if (grant) {
			setChangingAccess(true);
			const removed = await removeGrant(shown, grant.id, `workspace:${grant.orgId}`, "artifacts.share.access.changeFailed");
			setChangingAccess(false);
			if (!removed) return;
		}
		if (next !== access) await changeAccess(shown, next);
	};

	const addSubjects = (shareId: string, input: CloudShareInvite, failed: GrantFailure, stagedAtPublish = false): Promise<boolean> => {
		const changes = grantChanges.current;
		const keys = [...(input.emails ?? []).map((email) => email.trim().toLowerCase()), ...(input.teamIds ?? []).map((teamId) => teamRemovingKey({ teamId }))];
		const batch: PendingInvite = {};
		for (const key of keys) changes.pending.set(key, batch);
		changes.tail = changes.tail.then(() => {
			if (changes !== grantChanges.current || changes.shareId !== shareId) return false;
			// A removal retires just its pick, even after the popover closes.
			// A later explicit invite for that key belongs to a different batch.
			const verified = changes.verified;
			// Pre-publish choices and General access have their own explicit actions.
			if (!stagedAtPublish && !input.workspace && !verified) return false;
			const selected = (key: string) => changes.pending.get(key) === batch && !verified?.has(key);
			const emails = input.emails?.filter((email) => selected(email.trim().toLowerCase()));
			const teamIds = input.teamIds?.filter((teamId) => selected(teamRemovingKey({ teamId })));
			if (!emails?.length && !teamIds?.length && !input.workspace) return true;
			batch.dispatched = sendSubjects(shareId, {
				...(emails?.length ? { emails } : {}),
				...(teamIds?.length ? { teamIds, orgId: input.orgId } : {}),
				...(input.workspace ? { workspace: true, orgId: input.orgId } : {}),
			}, failed);
			return batch.dispatched;
		}).finally(() => {
			for (const key of keys) {
				if (changes.pending.get(key) === batch) changes.pending.delete(key);
			}
		});
		return changes.tail;
	};
	const sendSubjects = async (shareId: string, input: CloudShareInvite, failed: GrantFailure): Promise<boolean> => {
		startAction();
		const changes = grantChanges.current;
		const revision = changes.revision;
		setPhase((current) => current.kind === "published" && current.share.id === shareId ? { ...current, inviting: true } : current);
		try {
			const grants = await aoBridge.cloudShare.invite(baseUrl, shareId, input);
			if (changes !== grantChanges.current) return true;
			if (revision !== changes.revision) {
				loadGrants(shareId);
				return true;
			}
			++changes.revision;
			changes.verified = recipientIds(grants);
			setPhase((current) => current.kind === "published" && current.share.id === shareId
				? { ...current, grants, share: { ...current.share, grantCount: grants.people.length }, checkingGrants: false, grantsError: undefined, error: undefined }
				: current);
			return true;
		} catch (error) {
			setPhase((current) => current.kind === "published" && current.share.id === shareId ? { ...current, error: t(failed, { message: errorMessage(error) }) } : current);
			return false;
		} finally {
			setPhase((current) => current.kind === "published" && current.share.id === shareId ? { ...current, inviting: false } : current);
		}
	};
	const invite = (shown: Extract<Phase, { kind: "published" }>, { emails, teams }: ArtifactRecipients): Promise<boolean> =>
		addSubjects(shown.share.id, {
			...(emails.length > 0 ? { emails } : {}),
			...(teams.length > 0 && teamWorkspace ? { orgId: teamWorkspace.id, teamIds: teams.map((team) => team.teamId) } : {}),
		}, "artifacts.share.people.inviteFailed");

	// Stops the link being shared with one person, team or workspace.
	const removeGrant = async (shown: Extract<Phase, { kind: "published" }>, grantId: string, removingKey: string, failed: GrantFailure = "artifacts.share.people.removeFailed"): Promise<boolean> => {
		startAction();
		setRemoving((current) => new Set(current).add(removingKey));
		const shareId = shown.share.id;
		const changes = grantChanges.current;
		const revision = changes.revision;
		const pending = changes.pending.get(removingKey)?.dispatched;
		changes.pending.delete(removingKey);
		try {
			await aoBridge.cloudShare.removeGrant(baseUrl, shareId, grantId);
			// Invite returns the whole list. A different ID could be a grant
			// restored in another window. Only the owner can select it for removal.
			if (pending) await pending;
			if (changes !== grantChanges.current) return true;
			if (changes.verified?.get(removingKey) === grantId) changes.verified.delete(removingKey);
			const superseded = revision !== changes.revision;
			if (pending || superseded || shown.checkingGrants) loadGrants(shareId);
			else ++changes.revision;
			setPhase((current) => {
				if (current.kind !== "published" || current.share.id !== shareId) return current;
				const before = current.grants ?? { people: [], teams: [], workspaces: [] };
				const grants: CloudShareGrants = {
					people: before.people.filter((grant) => grant.id !== grantId),
					teams: before.teams.filter((grant) => grant.id !== grantId),
					workspaces: before.workspaces.filter((grant) => grant.id !== grantId),
				};
				const verifyRemoved = new Set(current.verifyRemoved);
				if (pending) verifyRemoved.add(removingKey);
				else verifyRemoved.delete(removingKey);
				return { ...current, grants, verifyRemoved, share: { ...current.share, grantCount: grants.people.length }, error: superseded ? current.error : undefined };
			});
			return true;
		} catch (error) {
			if (changes === grantChanges.current && (pending || shown.checkingGrants || revision !== changes.revision)) loadGrants(shareId);
			else ++changes.revision;
			setPhase((current) => current.kind === "published" && current.share.id === shareId ? { ...current, error: t(failed, { message: errorMessage(error) }) } : current);
			return false;
		} finally {
			if (changes === grantChanges.current) {
				setRemoving((current) => {
					const next = new Set(current);
					next.delete(removingKey);
					return next;
				});
			}
		}
	};
	const removePerson = (shown: Extract<Phase, { kind: "published" }>, person: ArtifactPerson) => {
		if (!person.id) return;
		recipientInput.current?.focus();
		void removeGrant(shown, person.id, person.email.trim().toLowerCase());
	};
	const removeTeam = (shown: Extract<Phase, { kind: "published" }>, team: ArtifactTeam) => {
		if (!team.id) return;
		recipientInput.current?.focus();
		void removeGrant(shown, team.id, teamRemovingKey(team));
	};

	// Every state is a title, its body, and one action row whose primary
	// action sits at the right; its left holds the plan count or Unpublish.
	const heading = (text: string) => <p className="truncate text-control font-medium text-foreground">{text}</p>;
	const titled = (action: string) => (
		<p className="truncate text-control text-foreground" data-share-title="">
			<span className="font-semibold">{action}</span> <span className="text-muted-foreground">{publishTitle(name)}</span>
		</p>
	);
	const status = (text: string, role?: "alert" | "status") => (
		<p role={role} className={cn("mt-1.5 text-caption", role === "alert" ? "text-error" : "text-muted-foreground")}>{text}</p>
	);
	// What a published page left out of the files it uses, if anything.
	const pageFilesStatus = (files: CloudSharePageFiles | undefined) => {
		if (files?.unsupported) return status(t("artifacts.share.pageFiles.unsupported"), "status");
		if (files?.unscanned) return status(t("artifacts.share.pageFiles.unscanned", { size: MAX_SCANNED_PAGE_MIB }), "status");
		if (!files) return null;
		if (!files.skipped && !files.outside && !files.libraries && !files.limitedVideos) return null;
		return (
			<>
				{files.skipped ? <SkippedPageFiles files={files} /> : null}
				{files.outside ? <OutsidePageFiles outside={files.outside} /> : null}
				{files.libraries ? <LibraryPageFiles libraries={files.libraries} /> : null}
				{files.limitedVideos ? <LimitedVideoPageFiles videos={files.limitedVideos} /> : null}
			</>
		);
	};
	const note = (text: string) => (
		<p role="status" className="rounded-md bg-status-in-review/10 px-2.5 py-2 text-caption leading-4 text-status-in-review" data-share-note="">{text}</p>
	);
	// Buttons and inputs inherit their font (styles.css), so the row sets the
	// buttons' size and meta() the smaller secondary text. Labels too long for
	// one line, as in German, wrap with the actions at the right.
	const footer = (left: ReactNode, right: ReactNode) => (
		<div className="mt-4 flex min-h-control-md flex-wrap items-center justify-between gap-2 text-xs">
			{/* Not clipped: Unpublish sits a little outside it, so its label lines up with the title. */}
			<div className="min-w-0">{left}</div>
			<div className="ml-auto flex shrink-0 items-center gap-1.5">{right}</div>
		</div>
	);
	/** Secondary footer text, such as the plan usage. */
	const meta = (text: string) => <span className="block truncate text-caption text-muted-foreground tabular-nums">{text}</span>;
	const ownerIdentity = { name: owner?.displayName, email: owner?.email };
	// Sharing a link with everyone at a workspace is off for now: the app
	// cannot yet tell a workspace on a Cloud plan from a free one. Only a
	// published link already shared with its workspace shows that choice, as
	// the one it has, and choosing another access stops it.
	const workspaceChoice = (audience: ArtifactAudience) => teamWorkspace && audience === "workspace" ? { name: workspaceName } : undefined;

	const linkKnown = alreadyPublished || unpublishOnOpen;

	switch (phase.kind) {
		case "loading":
			return <>{titled(t("artifacts.share.title.publish"))}{status(t("artifacts.share.checking"))}</>;
		case "signin":
			return (
				<>
					{linkKnown ? titled(t("artifacts.share.title.published")) : heading(t("artifacts.share.signInTitle"))}
					{status(t(linkKnown ? "artifacts.share.people.loadFailed" : "artifacts.share.signInDescription"))}
					{footer(null, <Button onClick={signIn} size="sm" type="button" variant="primary">{t("artifacts.share.signIn")}</Button>)}
				</>
			);
		case "unsupported":
			return <>{titled(t("artifacts.share.title.publish"))}{status(t(isUnplayableShareVideo(name) ? "artifacts.share.videoFormat" : "artifacts.share.videoUnserved"))}</>;
		case "notOwner":
			return <>{titled(t("artifacts.share.title.publish"))}{status(t("artifacts.share.notOwner"))}</>;
		case "limit":
			return (
				<>
					{heading(t("artifacts.share.upgradeTitle"))}
					{status(t("artifacts.share.limitReached", { limit: phase.limit }))}
					{footer(
						null,
						<Button onClick={() => { onClose(); noteUpgradeSource("artifact_limit"); openSettings("billing"); }} size="sm" type="button" variant="primary">
							{t("artifacts.share.upgrade")}
						</Button>,
					)}
				</>
			);
		case "setup": {
			const { inspection, links } = phase;
			const going = goingAtPublish(inspection).length;
			const people: ArtifactPerson[] = staged.map((email) => ({ email, pending: true }));
			// One publish shares the link with at most this many; more are added once it is live.
			const stageEmails = (emails: string[]): boolean => {
				const next = [...staged, ...emails.map((email) => email.toLowerCase()).filter((email, index, all) => !staged.includes(email) && all.indexOf(email) === index)];
				if (next.length > MAX_INVITES_PER_REQUEST) {
					setStagedOver(true);
					return false;
				}
				setStagedOver(false);
				setStaged(next);
				return true;
			};
			const stageRecipients = ({ emails, teams }: ArtifactRecipients): boolean => {
				const added = teams.filter((team, index, all) => !stagedTeams.some((staged) => staged.teamId === team.teamId) && all.findIndex((other) => other.teamId === team.teamId) === index);
				if (stagedTeams.length + added.length > MAX_INVITES_PER_REQUEST) {
					setStagedOver(true);
					return false;
				}
				if (!stageEmails(emails)) return false;
				setStagedTeams([...stagedTeams, ...added.map((team) => ({ teamId: team.teamId, name: team.name, memberCount: team.memberCount, pending: true }))]);
				return true;
			};
			return (
				<>
					{titled(t("artifacts.share.title.publish"))}
					{phase.changed ? status(t("artifacts.share.changed"), "status") : phase.unpublished ? status(t("artifacts.share.unpublished")) : null}
					{links.privateLinks ? (
						<div className="mt-3.5 flex flex-col gap-3.5">
							<ArtifactRecipientField
								onSubmit={stageRecipients}
								orgId={org?.id ?? ""}
								teams={Boolean(teamWorkspace)}
								unavailable={new Set([...staged.map((email) => `email:${email}`), ...stagedTeams.map(teamRemovingKey)])}
							/>
							{stagedOver ? <p role="alert" className="-mt-2 text-caption leading-4 text-error">{t("artifacts.share.people.tooManyBeforePublish", { count: MAX_INVITES_PER_REQUEST })}</p> : null}
							<ArtifactPeopleList
								onRemove={(person) => {
									setStagedOver(false);
									setStaged((current) => current.filter((email) => email !== person.email));
								}}
								onRemoveTeam={(team) => {
									setStagedOver(false);
									setStagedTeams((current) => current.filter((staged) => staged.teamId !== team.teamId));
								}}
								owner={ownerIdentity}
								people={people}
								teams={stagedTeams}
							/>
							<ArtifactGeneralAccess
								access={stagedAccess}
								invited={staged.length + stagedTeams.length}
								onChange={(next) => setStagedAccess(next === "workspace" ? "restricted" : next)}
							/>
						</div>
					) : null}
					{going > 0 ? (
						<label className="mt-3 flex items-center gap-3 text-sm text-foreground" data-testid="share-keep-threads">
							<span className="flex min-w-0 flex-1 flex-col">
								<span className="font-medium">{t("artifacts.share.keepThreads")}</span>
								<span className="text-xs text-muted-foreground">{t("artifacts.share.keepThreadsHint", { count: going })}</span>
							</span>
							<Switch checked={keepThreads} onCheckedChange={setKeepThreads} />
						</label>
					) : null}
					{openThreads.length > going ? <p className="mt-3 text-xs text-muted-foreground" data-testid="share-other-version-threads">{t("artifacts.share.otherVersionThreads", { count: openThreads.length - going })}</p> : null}
					{footer(
						links.unlimited ? null : meta(t("artifacts.share.usage", { left: Math.max(0, links.limit - links.used), limit: links.limit })),
						<Button
							onClick={() => void publish(inspection, links, undefined, {
								access: stagedAccess,
								emails: staged,
								teamIds: stagedTeams.map((team) => team.teamId),
							})}
							size="sm"
							type="button"
							variant="primary"
						>
							{t("artifacts.share.publish")}
						</Button>,
					)}
				</>
			);
		}
		case "uploading": {
			const sentence = phase.access === "restricted"
				? phase.invited > 0 ? t("artifacts.share.access.willHave", { count: phase.invited }) : t("artifacts.share.access.privateUploading")
				: accessSentence(t, "anyone", 0);
			const { Icon, className: iconClass } = shareAccessIcon(phase.access);
			return (
				<>
					{titled(t("artifacts.share.title.publishing"))}
					<div className="mt-3.5 flex items-start gap-2.5 rounded-md bg-muted/40 py-2 pr-2 pl-2.5" data-share-uploading="">
						<span className={cn("grid size-6 shrink-0 place-items-center rounded-full bg-muted", iconClass)} aria-hidden="true">
							<Icon className="size-icon-sm" />
						</span>
						<span className="flex min-w-0 flex-col">
							<span className="text-control font-medium text-foreground">{accessName(t, phase.access, phase.invited)}</span>
							<span className="text-xs leading-5 text-muted-foreground">{sentence}</span>
						</span>
					</div>
					{footer(
						null,
						<>
							{/* A cloud file is copied by the control plane in one quick request: nothing to cancel. */}
							{onThisComputer ? (
								<Button onClick={() => void aoBridge.cloudShare.cancel()} size="sm" type="button" variant="ghost">{t("artifacts.share.cancel")}</Button>
							) : null}
							<Button loading loadingLabel={t("artifacts.share.publishing")} size="sm" type="button" variant="primary">
								{t("artifacts.share.publish")}
							</Button>
						</>,
					)}
				</>
			);
		}
		case "published": {
			const { share, grants } = phase;
			const link = artifactShareUrl(share);
			const access: CloudShareAccess = isPrivateShare(share) ? "restricted" : "anyone";
			const invited = grants ? grants.people.length + grants.teams.length : share.grantCount ?? 0;
			const checkingRecipients = phase.checkingGrants;
			const sharedWithWorkspace = Boolean(teamWorkspace && grants?.workspaces.some((workspace) => workspace.orgId === teamWorkspace.id));
			const audience: ArtifactAudience = access === "restricted" && sharedWithWorkspace ? "workspace" : access;
			if (phase.unpublishing === "confirm" || phase.unpublishing === "busy") {
				const busy = phase.unpublishing === "busy";
				return (
					<>
						{heading(t("artifacts.share.unpublishTitle"))}
						{status(invited > 0 ? t("artifacts.share.unpublishInvited", { count: invited }) : t("artifacts.share.unpublishDescription"))}
						{invited > 0 ? status(t("artifacts.share.unpublishAgain")) : null}
						{pageTakesThreads ? status(t("artifacts.share.unpublishComments")) : null}
						{footer(
							null,
							<>
								<Button disabled={busy} onClick={() => unpublishOnOpen ? onClose() : setPhase({ ...phase, unpublishing: undefined })} size="sm" type="button" variant="ghost">
									{t("artifacts.share.cancel")}
								</Button>
								<Button loading={busy} loadingLabel={t("artifacts.share.unpublishing")} onClick={() => void unpublish(phase)} size="sm" type="button" variant="destructive">
									{t("artifacts.share.unpublish")}
								</Button>
							</>,
						)}
					</>
				);
			}
			const people: ArtifactPerson[] = (grants?.people ?? []).map((grant) => ({ email: grant.email, id: grant.id }));
			const teams: ArtifactTeam[] = (grants?.teams ?? []).flatMap((grant) => grant.teamId
				? [{ teamId: grant.teamId, name: grant.name, memberCount: grant.memberCount, id: grant.id }] : []);
			const stillShared = phase.checkingGrants || phase.grantsError ? [] : [
				...people.filter((person) => phase.verifyRemoved?.has(person.email.trim().toLowerCase())).map((person) => person.email),
				...teams.filter((team) => phase.verifyRemoved?.has(teamRemovingKey(team))).map((team) => team.name),
			];
			return (
				<>
					{titled(t("artifacts.share.title.published"))}
					{phase.changed ? status(t("artifacts.share.changed"), "status") : null}
					{pageFilesStatus(phase.pageFiles)}
					<div className="mt-3.5 flex flex-col gap-3.5">
						{privateLinks ? (
							<>
								<ArtifactRecipientField
									inputRef={recipientInput}
									key={share.id}
									verified={Boolean(grants && !phase.grantsError && !phase.checkingGrants)}
									onSubmit={(recipients) => invite(phase, recipients)}
									orgId={org?.id ?? ""}
									teams={Boolean(teamWorkspace)}
									unavailable={new Set([...people.map((person) => `email:${person.email.trim().toLowerCase()}`), ...teams.map(teamRemovingKey)])}
								/>
								{phase.grantsError ? (
									<div className="-mt-1 flex items-center justify-between gap-2" role="alert" data-share-grants-error="">
										<p className="text-caption leading-4 text-error">{t("artifacts.share.people.loadFailed")}</p>
										<Button onClick={() => {
											recipientInput.current?.focus();
											loadGrants(share.id);
										}} size="xs" type="button" variant="secondary">{t("artifacts.share.retry")}</Button>
									</div>
								) : null}
								{checkingRecipients ? <p role="status" className="-mt-1 text-xs text-muted-foreground">{t("share.summary.checking")}</p> : null}
								{stillShared.map((name) => (
									<p key={name} role="alert" className="text-caption text-error wrap-anywhere">
										{t("artifacts.share.people.stillShared", { name })}
									</p>
								))}
								<ArtifactPeopleList
									onRemove={(person) => removePerson(phase, person)}
									onRemoveTeam={(team) => removeTeam(phase, team)}
									owner={ownerIdentity}
									people={people}
									removing={removing}
									teams={teams}
								/>
							</>
						) : null}
						<ArtifactGeneralAccess
							access={audience}
							recipientsUnknown={audience === "restricted" && (!grants || grants.workspaces.length > 0 || phase.grantsError || checkingRecipients || (phase.inviting && invited === 0))}
							choosable={privateLinks || access === "restricted"}
							disabled={changingAccess}
							invited={invited}
							onChange={(next) => void changeAudience(phase, next)}
							workspace={privateLinks ? workspaceChoice(audience) : undefined}
						/>
						{phase.narrowed && access === "restricted" ? note(t("artifacts.share.access.narrowed")) : null}
					</div>
					{/* Open threads still on this computer, kept back or not moved. */}
					{openThreads.length > 0 && viewsReadThreads(share) ? (
						<div className="mt-3 flex items-center gap-3 text-sm text-foreground" data-testid="share-move-threads">
							<span className="flex min-w-0 flex-1 flex-col">
								<span className="font-medium">{t("artifacts.share.keepThreads")}</span>
								<span className="text-xs text-muted-foreground">{t("artifacts.share.moveThreadsHint", { count: openThreads.length })}</span>
								<span className="text-xs text-muted-foreground">{t("artifacts.share.moveThreadsWarning")}</span>
							</span>
							<Button loading={movingThreads} onClick={() => void keepCommentThreads(share.slug, undefined, () => onPublishedPage(baseUrl, share.slug, file, revision))} size="xs" type="button" variant="secondary">
								{t("artifacts.share.moveThreads")}
							</Button>
						</div>
					) : null}
					{phase.error ? status(phase.error, "alert") : null}
					{footer(
						<Button
							className="-ml-2.5"
							onClick={() => setPhase({ ...phase, unpublishing: "confirm" })}
							size="sm"
							type="button"
							variant="destructive-ghost"
						>
							{t("artifacts.share.unpublish")}
						</Button>,
						<>
							<Button
								onClick={() => void aoBridge.clipboard.writeText(link).then(() => {
									setCopied(true);
									void captureRendererEvent("ao.artifacts.link_copied", { surface: "panel" });
								})}
								size="sm"
								type="button"
								variant={phase.republish ? "secondary" : "primary"}
							>
								{copied ? <Check aria-hidden="true" className="size-icon-xs" /> : <Copy aria-hidden="true" className="size-icon-xs" />}
								{t(copied ? "artifacts.share.copied" : "artifacts.share.copyLink")}
							</Button>
							{/* The file changed since it was published here: put the newer version on the link. */}
							{phase.republish ? (
								<Button onClick={() => void publish(phase.republish!.inspection, phase.republish!.links, share)} size="sm" type="button" variant="primary">
									{t("artifacts.share.republish")}
								</Button>
							) : null}
						</>,
					)}
				</>
			);
		}
		case "unpublished":
			return (
				<>
					{titled(t("artifacts.share.title.unpublished"))}
					{status(t(privateLinks ? "artifacts.share.unpublishedDescription" : "artifacts.share.unpublishedDescriptionPublic"))}
					{footer(null, <Button onClick={() => load()} size="sm" type="button" variant="primary">{t("artifacts.share.publish")}</Button>)}
				</>
			);
		case "error":
			return (
				<>
					{titled(t(phase.unread && linkKnown ? "artifacts.share.title.published" : "artifacts.share.title.publish"))}
					{status(phase.unread && linkKnown ? t("artifacts.share.people.loadFailed") : t("artifacts.share.failed", { message: phase.message }), "alert")}
					{footer(null, <Button onClick={() => load({ publishNow: !unpublishOnOpen })} size="sm" type="button" variant="secondary">{t("artifacts.share.retry")}</Button>)}
				</>
			);
	}
}

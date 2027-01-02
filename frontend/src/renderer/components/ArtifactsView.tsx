import { useArtifactName } from "../hooks/useMoreArtifacts";
import { artifactFileIcon, artifactTypeLabel } from "./artifact-file-icon";
import { ChevronDown, ChevronRight, File, Filter, List, Package, Pin, Plus, SelectMultiple, Trash2, X } from "@/components/app-icons";
import { sharedArtifactLinkId } from "../../../../packages/shared/artifacts/shared-artifact-link";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { ProjectIcon } from "./ProjectIcon";
import { ScrollArea } from "radix-ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { useTranslation } from "react-i18next";
import { useCreateArtifactSession } from "../hooks/useCreateArtifactSession";
import { deleteSessionArtifactFile } from "../hooks/useSessionWorkspaceFiles";
import { cloudProjectsQueryKey, cloudSessionsQueryKey, sharedCloudWorkspacesQueryKey, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { keptArtifactsQueryKey } from "../hooks/useKeptArtifacts";
import { useStartSessionFromArtifact } from "../hooks/useStartSessionFromArtifact";
import { useAllArtifacts } from "../hooks/useAllArtifacts";
import {
	ARTIFACT_OWNERS,
	ARTIFACT_SHARINGS,
	SHARED_WITH_ME_GROUP_ID,
	ARTIFACT_TYPES,
	artifactChangeError,
	artifactContext,
	artifactCount,
	artifactKey,
	artifactLocation,
	artifactLocationCounts,
	artifactOpenedAt,
	artifactOwner,
	canChangeSessionArtifacts,
	filterArtifactGroups,
	hostArtifactLocation,
	pinsByArtifactId,
	artifactTitle,
	savedArtifactKey,
	sharedArtifactRow,
	type ArtifactGroup,
	type ArtifactLocation,
	type ArtifactOwner,
	type ArtifactRow,
} from "../lib/artifacts";
import { fileMediaKind } from "../lib/file-media";
import { formatTimeCompact } from "../lib/format-time";
import type { ArtifactRecentSource } from "../lib/artifact-telemetry";
import type { CloudCpArtifactShareView } from "../lib/cloud-cp";
import { recentFromView, recentStorageKey } from "../lib/recently-opened-artifacts";
import { captureRendererEvent } from "../lib/telemetry";
import { readOpenedArtifacts, recordArtifactOpened } from "../lib/opened-artifacts";
import { useRecentlyOpenedStore } from "../stores/recently-opened-store";
import type { SharedViewAccount } from "./SharedArtifactFrame";
import { LOCAL_HOST } from "../lib/hosts";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { cn } from "../lib/utils";
import { NO_ARTIFACT_FILTERS, useArtifactsViewStore, type ArtifactSort, type ArtifactViewMode } from "../stores/artifacts-view-store";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { DeferredArtifactActionsMenu } from "./ArtifactActionsMenu";
import { useArtifactShareFile, useShareAccess } from "./ShareArtifactPopover";
import { combinePublishedChecks, deleteTargets, prepareUnpublish, publishedCheck, warnLinksStillLive } from "../lib/unpublish-artifacts";
import { usePublishedLinkCount } from "../hooks/usePublishedLinkCount";
import { ArtifactGalleryCard, type ArtifactCardSelection } from "./ArtifactGalleryCard";
import { ArtifactShareMark } from "./ArtifactShareMark";
import { ConfirmDialog } from "./ConfirmDialog";
import { Checkbox } from "./ui/checkbox";
import { ArtifactPreviewModal } from "./ArtifactPreviewModal";
import { PageTopbar, PageTopbarTitle } from "./PageTopbar";
import { FilterChip, ToolbarSearch } from "./PageToolbar";
import { EmptyState } from "./EmptyState";
import { Button } from "./ui/button";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuCheckboxItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Pressable } from "./ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { useEdgeFadeRef } from "../hooks/useEdgeFade";
import { GridSpacer, useVirtualGridRows } from "../hooks/useVirtualGridRows";
import { artifactRenameContext, listArtifactPaths, type ListedArtifact, type ListedArtifactPaths } from "../lib/artifact-note-paths";

/** A row's session's files, all it lists, for which notes kept by path are a file's. */
type SessionFilesOf = (row: ArtifactRow) => readonly (ListedArtifact & { name: string })[];
const SessionFilesContext = createContext<SessionFilesOf>((row) => [row]);
const listedPathsByFiles = new WeakMap<readonly ListedArtifact[], ListedArtifactPaths>();

/** Whether another of the row's session's files was renamed from its path. */
function notesPathShared(row: ArtifactRow, files: readonly ListedArtifact[]): boolean {
	let listed = listedPathsByFiles.get(files);
	if (!listed) listedPathsByFiles.set(files, listed = listArtifactPaths(files));
	return artifactRenameContext(row, listed).pathShared;
}

// Small cards, up to five a row; each step keeps a card about 190px or wider.
const ARTIFACT_GRID_CLASS = "grid grid-cols-2 gap-3 @2xl:grid-cols-3 @4xl:grid-cols-4 @5xl:grid-cols-5";
const MAX_LIVE_PREVIEWS = 4;
/** How many selected names the bulk delete confirmation lists before "+N more". */
const MAX_CONFIRM_NAMES = 5;
/**
 * One row of Recently opened: the gallery's columns are 2 to 5 by the panel's
 * width, so five cards are built and the ones past the first row hidden.
 */
const MAX_RECENT_GALLERY = 5;
const RECENT_PAST_ROW_CLASSES = [undefined, undefined, "hidden @2xl:block", "hidden @4xl:block", "hidden @5xl:block"];
const MAX_RECENT_LIST = 2;
/** The Artifacts page's sections under All, as collapsedSections names them. */
const RECENT_SECTION_ID = "recent";
const LIBRARY_SECTION_ID = "library";
const NO_RECENT: never[] = [];

/** Where the open preview came from, for Recently opened and its telemetry. */
type PreviewSource = "page" | ArtifactRecentSource | "recently_opened";

/**
 * A project's icon as the sidebar draws it: its repository owner's avatar or
 * colour-coded letter tile, or a folder with avatars off.
 */
function ArtifactProjectIcon({ workspace, avatarUrl }: { workspace: Pick<WorkspaceSummary, "id" | "name" | "path">; avatarUrl?: string }) {
	return (
		<span aria-hidden="true" className="inline-flex size-icon-sm shrink-0 items-center justify-center">
			<ProjectIcon avatarUrl={avatarUrl} expanded={false} name={workspace.name} seed={workspace.path || workspace.id} />
		</span>
	);
}

/**
 * Every artifact agents have written, grouped by project: on this machine, and
 * in cloud sessions when the control plane keeps artifacts.
 */
export function ArtifactsView() {
	const nameOf = useArtifactName();
	const edgeFadeRef = useEdgeFadeRef<HTMLDivElement>();
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
	const fadeRef = useCallback((node: HTMLDivElement | null) => {
		edgeFadeRef(node);
		setScrollElement(node);
	}, [edgeFadeRef]);
	const { t } = useTranslation();
	const { groups, workspaceQuery, workspaces, remote, remoteHosts, hostLabels, keptQuery, sharedQuery, cloudArtifacts, sessionFiles, savedFiles, openedMoves } = useAllArtifacts();
	// A row's session's files: as its session lists them, or, for one no session lists, its group's rows.
	const sessionFilesOf = useCallback<SessionFilesOf>((row) => sessionFiles.get(`${row.hostId ?? ""}\u0000${row.sessionId}`)
		?? groups.flatMap((group) => group.rows).filter((other) => other.sessionId === row.sessionId && (other.hostId ?? "") === (row.hostId ?? "")), [groups, sessionFiles]);
	const { query, projectIds, location, types, sharings, owner, pinnedOnly } = useArtifactsViewStore((state) => state.filters);
	const setFilters = useArtifactsViewStore((state) => state.setFilters);
	const [preview, setPreview] = useState<{ row: ArtifactRow; projectName: string; source: PreviewSource } | null>(null);
	// Each preview opened counts as an open, for the composer's and palette's Recently opened.
	const previewKey = preview ? savedArtifactKey(preview.row) : undefined;
	const [openedArtifacts, setOpenedArtifacts] = useState(readOpenedArtifacts);
	useEffect(() => {
		if (!previewKey) return;
		recordArtifactOpened(previewKey);
		// Read again once the preview closes, so the cards do not move behind it.
		return () => setOpenedArtifacts(readOpenedArtifacts());
	}, [previewKey]);
	useEffect(() => {
		if (openedMoves > 0) setOpenedArtifacts(readOpenedArtifacts());
	}, [openedMoves]);
	// Someone else's link opened from the list came through Shared with me.
	const openPreview = useCallback((row: ArtifactRow, projectName: string) => setPreview({ row, projectName, source: row.shared ? "shared_with_me" : "page" }), []);
	// An artifact picked in the command palette opens here once.
	const openArtifact = useArtifactsViewStore((state) => state.openArtifact);
	useEffect(() => {
		if (!openArtifact) return;
		setPreview({ ...openArtifact, source: openArtifact.row.shared ? "shared_with_me" : "page" });
		useArtifactsViewStore.getState().requestOpenArtifact(null);
	}, [openArtifact]);
	// A shared link opened from outside the app (ao-app://shared-artifact) opens here once.
	const openSharedArtifact = useArtifactsViewStore((state) => state.openSharedArtifact);
	useEffect(() => {
		if (!openSharedArtifact) return;
		setPreview({ row: sharedArtifactRow(openSharedArtifact), projectName: t("artifacts.owner.shared"), source: "link" });
		useArtifactsViewStore.getState().requestOpenSharedArtifact(null);
	}, [openSharedArtifact, t]);
	// The open preview follows its row as the list refreshes, so a file an
	// agent rewrites shows its new content.
	const previewRow = useMemo(() => {
		if (!preview) return null;
		const key = artifactKey(preview.row);
		const rows = groups.flatMap((group) => group.rows);
		// A tracked file renamed while it is open is found by its identity.
		const { id, sessionId, hostId } = preview.row;
		return rows.find((row) => artifactKey(row) === key)
			?? (id ? rows.find((row) => row.id === id && row.sessionId === sessionId && (row.hostId ?? "") === (hostId ?? "")) : undefined)
			?? preview.row;
	}, [groups, preview]);
	// The previewed file's session's files, for which notes kept by path are its own.
	const previewSessionFiles = useMemo(() => (previewRow && !previewRow.kept ? sessionFilesOf(previewRow) : undefined), [previewRow, sessionFilesOf]);
	const view = useArtifactsViewStore((state) => state.view);
	const setView = useArtifactsViewStore((state) => state.setView);
	const savedPins = useArtifactsViewStore((state) => state.pinnedArtifactIds);
	const pinnedArtifactIds = useMemo(() => pinsByArtifactId(savedPins, savedFiles), [savedPins, savedFiles]);
	useEffect(() => {
		if (pinnedArtifactIds !== savedPins) useArtifactsViewStore.getState().setPinnedArtifacts(pinnedArtifactIds);
	}, [pinnedArtifactIds, savedPins]);
	const sort = useArtifactsViewStore((state) => state.sort);
	const setSort = useArtifactsViewStore((state) => state.setSort);
	const scratchpadName = t("standalone.workspaceName");
	const { client: cloudClient } = useCloudCp(cloudArtifacts);
	const cloudUserId = useCloudMeUserId(cloudArtifacts);
	const pinnedKeys = useMemo(() => pinnedOnly ? new Set(pinnedArtifactIds) : undefined, [pinnedOnly, pinnedArtifactIds]);
	const filters = useMemo(
		() => ({ query, projectIds, location, types, sharings, owner, cloudUserId, onlyKeys: pinnedKeys }),
		[query, projectIds, location, types, sharings, owner, cloudUserId, pinnedKeys],
	);
	const visibleGroups = useMemo(() => filterArtifactGroups(groups, filters, scratchpadName), [groups, filters, scratchpadName]);
	// Each location chip counts what choosing it would show under the other filters.
	const locationCounts = useMemo(() => artifactLocationCounts(groups, filters, scratchpadName), [groups, filters, scratchpadName]);
	const hasArtifacts = artifactCount(groups) > 0;
	// One list, newest change (or name) first, with pinned artifacts kept at the
	// top. The filters narrow it; nothing splits it into sections.
	const cards = useMemo(() => {
		const pinned = new Set(pinnedArtifactIds);
		return visibleGroups
			.flatMap((group) => group.rows.map((row) => {
				const place = artifactLocation(row, group);
				return {
					row,
					local: place === "local",
					projectName: withHostLabel(group.isScratchpad ? t("standalone.workspaceName") : group.name, group.hostId && hostLabels.get(group.hostId)),
					placeName: place === "cloud" ? t("artifacts.locationCloud")
						: place === "local" ? t("artifacts.locationLocal")
						: (row.hostId && hostLabels.get(row.hostId)) || t("artifacts.locationRemote"),
					owner: artifactOwner(row, cloudUserId),
					pinned: pinned.has(savedArtifactKey(row)),
				};
			}))
			.sort((left, right) => Number(right.pinned) - Number(left.pinned)
				|| (sort === "name"
					? artifactTitle(left.row.name).localeCompare(artifactTitle(right.row.name))
					: (Date.parse(right.row.updatedAt) || 0) - (Date.parse(left.row.updatedAt) || 0)));
	}, [visibleGroups, pinnedArtifactIds, hostLabels, cloudUserId, sort, t]);
	const createArtifact = useCreateArtifactSession();
	const clearFilters = () => setFilters(NO_ARTIFACT_FILTERS);
	const locationOptions: { value: ArtifactLocation | undefined; label: string }[] = [
		{ value: undefined, label: t("artifacts.locationAll") },
		{ value: "local", label: t("artifacts.locationLocal") },
		// One per saved remote host, under the name the host is listed by.
		...(remoteHosts ?? []).map((host) => ({ value: hostArtifactLocation(host.hostId), label: host.label })),
		// Cloud artifacts show only where the control plane keeps them, or where links are shared with this person.
		...(cloudArtifacts || groups.some((group) => group.id === SHARED_WITH_ME_GROUP_ID) ? [{ value: "cloud" as const, label: t("artifacts.locationCloud") }] : []),
	];
	// Machines whose list did not load, among those shown: said so, with a retry, instead of
	// leaving their artifacts silently missing.
	const failedHosts = (remoteHosts ?? []).filter((host) => remote.failedHostIds.includes(host.hostId)
		&& (location === undefined || location === hostArtifactLocation(host.hostId)));
	const localFailed = Boolean(workspaceQuery.error || keptQuery.isError) && (!hasArtifacts || location === undefined || location === "local");
	const cloudFailed = Boolean(workspaceQuery.cloudError) && (!hasArtifacts || location === undefined || location === "cloud");
	const projectName = (group: ArtifactGroup) => withHostLabel(group.isScratchpad ? scratchpadName : group.name, group.hostId && hostLabels.get(group.hostId));
	const selectedProjects = groups.filter((group) => projectIds.includes(group.id));
	const filtering = projectIds.length > 0 || types.length > 0 || sharings.length > 0 || owner !== undefined || pinnedOnly;
	// A submenu row's current value: "Any" for none, the values when few, else their count.
	const chosen = (values: readonly string[], none: string) => values.length === 0
		? none
		: values.length <= 2 ? values.join(", ") : t("artifacts.selectedCount", { count: values.length });
	const ownerLabel = (value: ArtifactOwner) => t(`artifacts.ownerFilter.${value}`);
	const queryClient = useQueryClient();
	const retryLocal = () => {
		if (workspaceQuery.error) void workspaceQuery.refetch();
		if (keptQuery.isError) void keptQuery.refetch();
	};
	const retryCloud = () => {
		for (const queryKey of [cloudProjectsQueryKey, cloudSessionsQueryKey, sharedCloudWorkspacesQueryKey]) void queryClient.invalidateQueries({ queryKey });
	};
	// Another member's cloud session files are view only, so they cannot be selected.
	// A bundle row stands for one of its files, so deleting it would leave the
	// rest of the bundle behind; it has no Delete in its menu either.
	const deleteBlockedReason = (row: ArtifactRow) => row.bundle
		? t("artifacts.bundleNotDeletable")
		: row.shared ? t("artifacts.viewOnly") : canChangeSessionArtifacts(row.cloud, cloudUserId) ? undefined : t("artifacts.viewOnly");
	const [selecting, setSelecting] = useState(false);
	const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
	const [confirmingBulkDelete, setConfirmingBulkDelete] = useState(false);
	const selectButtonRef = useRef<HTMLButtonElement>(null);
	const createButtonRef = useRef<HTMLElement>(null);
	const bulkDeleteSucceededRef = useRef(false);
	const restoreBulkDeleteFocus = useRestoreFocusOnClose(confirmingBulkDelete);
	// A selected file deleted elsewhere leaves the selection as the list
	// refreshes, so a later file at the same path starts unselected. The
	// check runs against every artifact, not the filtered cards: the
	// selection outlives the filters, so the confirmation names every file.
	useEffect(() => {
		const present = new Set(groups.flatMap((group) => group.rows.map(artifactKey)));
		setSelectedIds((current) => {
			const kept = [...current].filter((id) => present.has(id));
			return kept.length === current.size ? current : new Set(kept);
		});
	}, [groups]);
	const selectedRows = useMemo(
		() => groups.flatMap((group) => group.rows).filter((row) => selectedIds.has(artifactKey(row))),
		[groups, selectedIds],
	);
	const selectableVisibleIds = cards.filter(({ row }) => !deleteBlockedReason(row)).map(({ row }) => artifactKey(row));
	const allVisibleSelected = selectableVisibleIds.length > 0 && selectableVisibleIds.every((id) => selectedIds.has(id));
	const toggleSelected = (id: string) => setSelectedIds((current) => {
		const next = new Set(current);
		if (!next.delete(id)) next.add(id);
		return next;
	});
	const toggleAllVisible = () => setSelectedIds((current) => {
		const next = new Set(current);
		for (const id of selectableVisibleIds) {
			if (allVisibleSelected) next.delete(id);
			else next.add(id);
		}
		return next;
	});
	const stopSelecting = () => {
		setSelecting(false);
		setSelectedIds(new Set());
	};
	// Each file is deleted on its own; the ones that fail stay selected so
	// the person can retry them.
	// A published file's link is looked up before its delete and unpublished
	// once that file is gone; a file that failed to delete keeps its link.
	const { baseUrl: shareBaseUrl } = useShareAccess();
	const selectedPublished = usePublishedLinkCount(
		shareBaseUrl,
		combinePublishedChecks(selectedRows.map((row) => publishedCheck(rowSession(row), [row]))),
		confirmingBulkDelete,
	);
	const bulkDelete = useMutation({
		mutationFn: async (rows: readonly ArtifactRow[]) => {
			const links = await Promise.all(rows.map(async (row) => prepareUnpublish(shareBaseUrl, await deleteTargets(shareBaseUrl, rowSession(row), [row]), {
				deleting: [{ hostId: row.hostId, sessionId: row.sessionId, path: row.path, id: row.id }],
			})));
			const results = await Promise.allSettled(rows.map((row) => row.cloud
				? cloudClient.deleteSessionArtifact(row.cloud.orgId, row.sessionId, row.path).catch((error: unknown) => { throw artifactChangeError(error, t("artifacts.viewOnly")); })
				: deleteSessionArtifactFile({ path: row.path, sessionId: row.sessionId, hostId: row.hostId })));
			// Unsent comments on a deleted file have nothing left to point at.
			rows.forEach((row, index) => {
				if (results[index]?.status !== "fulfilled") return;
				useArtifactCommentsStore.getState().pruneArtifact(row.sessionId, row.path, row.hostId, row.id, notesPathShared(row, sessionFilesOf(row)));
			});
			const linksLive = await Promise.all(links.map((link, index) => results[index]?.status === "fulfilled" ? link.unpublish() : 0));
			warnLinksStillLive(t, linksLive.reduce((sum, count) => sum + count, 0));
			const deleted = rows.filter((_, index) => results[index]?.status === "fulfilled").map(artifactKey);
			const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
			const { unpinArtifact } = useArtifactsViewStore.getState();
			rows.forEach((row, index) => {
				if (results[index]?.status === "fulfilled") unpinArtifact(savedArtifactKey(row));
			});
			setSelectedIds((current) => new Set([...current].filter((id) => !deleted.includes(id))));
			const hostIds = new Set(rows.flatMap((row) => row.hostId && !row.cloud ? [row.hostId] : []));
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost() }),
				...(rows.some((row) => row.kept) ? [queryClient.invalidateQueries({ queryKey: keptArtifactsQueryKey })] : []),
				...[...hostIds].map((hostId) => queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) })),
				...(rows.some((row) => row.cloud) ? [queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey })] : []),
			]);
			if (failures.length > 0) {
				const reason = failures[0];
				throw new Error(t("artifacts.bulkDeleteFailed", {
					failed: failures.length,
					total: rows.length,
					message: reason instanceof Error ? reason.message : String(reason),
				}));
			}
		},
		onSuccess: () => {
			bulkDeleteSucceededRef.current = true;
			setConfirmingBulkDelete(false);
			stopSelecting();
		},
	});
	const confirmBulkDelete = () => {
		bulkDeleteSucceededRef.current = false;
		bulkDelete.reset();
		setConfirmingBulkDelete(true);
	};
	const focusFallbackControl = useCallback((event: Event) => {
		const selectButton = selectButtonRef.current;
		const createControl = createButtonRef.current;
		const target = selectButton?.isConnected && !selectButton.disabled
			? selectButton
			: createControl?.isConnected && !(createControl instanceof HTMLButtonElement && createControl.disabled)
				? createControl
				: null;
		if (!target) return;
		event.preventDefault();
		target.focus();
	}, []);
	const handleBulkDeleteCloseAutoFocus = useCallback((event: Event) => {
		if (!bulkDeleteSucceededRef.current) {
			restoreBulkDeleteFocus(event);
			if (!event.defaultPrevented) focusFallbackControl(event);
			return;
		}
		bulkDeleteSucceededRef.current = false;
		focusFallbackControl(event);
	}, [focusFallbackControl, restoreBulkDeleteFocus]);
	useEffect(() => {
		if (!selecting || confirmingBulkDelete) return;
		const onKeyDown = (event: KeyboardEvent) => {
			// Escape inside search or an open menu closes that first.
			if (event.key !== "Escape" || event.defaultPrevented) return;
			setSelecting(false);
			setSelectedIds(new Set());
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [selecting, confirmingBulkDelete]);
	const selectionFor = (row: ArtifactRow, projectName: string): ArtifactCardSelection | undefined => {
		if (!selecting) return undefined;
		const id = artifactKey(row);
		return {
			selected: selectedIds.has(id),
			disabledReason: deleteBlockedReason(row),
			label: t("artifacts.selectArtifact", { name: nameOf(row.name) }),
			description: `${projectName} · ${row.sessionTitle} · ${row.path}`,
			onToggle: () => toggleSelected(id),
		};
	};

	// Recently opened: other people's links this person opened here, kept per
	// account, with their own artifacts they opened here.
	const sharedCp = useCloudCp();
	const recentKey = sharedCp.ready ? recentStorageKey(sharedCp.baseUrl, sharedCp.userId) : null;
	useEffect(() => {
		useRecentlyOpenedStore.getState().load(recentKey);
	}, [recentKey]);
	// Only the signed-in account's: until its list loads, another account's never shows.
	const recentEntries = useRecentlyOpenedStore((state) => state.key === recentKey ? state.entries : NO_RECENT);
	// Links published from this computer: opening one is opening a file listed in
	// Library already, so it is not listed again. Hidden, never deleted: another
	// account signed in here may have opened it as someone else's link.
	const ownLinkIds = useMemo(() => new Set(groups
		.filter((group) => group.id !== SHARED_WITH_ME_GROUP_ID)
		.flatMap((group) => group.rows.flatMap((row) => {
			const linkId = row.shareUrl ? sharedArtifactLinkId(row.shareUrl) : null;
			return linkId ? [linkId] : [];
		}))), [groups]);
	const recentOthers = useMemo(() => recentEntries.filter((entry) => !ownLinkIds.has(entry.linkId)), [recentEntries, ownLinkIds]);
	// Sections only on the plain All view: a search, filter or location shows the one list as before.
	// Selecting keeps them, so the cards under the pointer do not move.
	const showSections = location === undefined && !filtering && query.trim() === "";
	const collapsedSections = useArtifactsViewStore((state) => state.collapsedSections);
	const toggleSection = useArtifactsViewStore((state) => state.toggleSection);
	const recentFolded = collapsedSections.includes(RECENT_SECTION_ID);
	const untitled = t("artifacts.recentlyOpened.untitled");
	const recentCards = useMemo(() => {
		if (!showSections) return [];
		const others = recentOthers.map((entry) => ({
			entry,
			// A link stored without a name reads as untitled; it opens like any shared row.
			row: sharedArtifactRow({ ...entry, name: entry.name.trim() ? entry.name : untitled }),
			time: Date.parse(entry.openedAt) || 0,
		}));
		const own = cards
			.filter((card) => card.owner === "mine" && !card.row.shared)
			.flatMap((card) => {
				const time = artifactOpenedAt(card.row, openedArtifacts);
				return time === undefined ? [] : [{ card, time }];
			});
		return [...others, ...own]
			.sort((left, right) => right.time - left.time)
			.slice(0, view === "gallery" ? MAX_RECENT_GALLERY : MAX_RECENT_LIST);
	}, [showSections, recentOthers, cards, openedArtifacts, view, untitled]);
	// Only the cards on screen and near it are built; a long list would otherwise build every card at once.
	// Recently opened sits above the list under All; when it folds or grows the list moves.
	const grid = useVirtualGridRows(cards.length, scrollElement, `${recentFolded}:${recentCards.length}:${view}`);
	// Only the first few pages, PDFs and local videos render live; the rest show their thumbnail.
	// Someone else's page in the first two Recently opened cards (shown at every
	// width) comes first: it has no snapshot to fall back on.
	const livePreviews = useMemo(() => {
		const live = new Set<string>();
		// A folded Recently opened draws nothing, so it takes no slot.
		for (const [index, item] of recentFolded ? [] : recentCards.entries()) {
			if (index < 2 && "entry" in item && item.row.kind === "html") live.add(artifactKey(item.row));
		}
		for (const { row } of cards) {
			if (live.size >= MAX_LIVE_PREVIEWS) break;
			const remote = row.hostId && row.hostId !== LOCAL_HOST;
			const page = row.kind === "html" && (row.cloud || (row.rawUrl && (row.inlineUrl || remote)));
			const pdf = /\.pdf$/i.test(row.path) && (row.cloud || row.rawUrl);
			const video = !row.cloud && fileMediaKind(row.path) === "video" && Boolean(row.rawUrl);
			if (page || pdf || video) live.add(artifactKey(row));
		}
		return live;
	}, [recentCards, recentFolded, cards]);
	const [confirmingRecentClear, setConfirmingRecentClear] = useState(false);
	// Stable, so the memoized cards it is passed to redraw only when their own props change.
	const removeRecent = useCallback((linkId: string) => {
		if (!useRecentlyOpenedStore.getState().remove(linkId)) return;
		void captureRendererEvent("ao.artifacts.recent_removed", { action: "remove", count: 1 });
	}, []);
	const clearRecent = () => {
		// Only the links shown: hidden ones (published from this computer) stay, as everywhere else.
		const count = useRecentlyOpenedStore.getState().clear(new Set(recentOthers.map((entry) => entry.linkId)));
		setConfirmingRecentClear(false);
		if (count > 0) void captureRendererEvent("ao.artifacts.recent_removed", { action: "clear", count });
	};
	const openRecentShared = useCallback((row: ArtifactRow) => {
		setPreview({ row, projectName: t("artifacts.owner.shared"), source: "recently_opened" });
		void captureRendererEvent("ao.artifacts.recent_opened", { owner: "shared" });
	}, [t]);
	const openRecentOwn = useCallback((row: ArtifactRow, projectName: string) => {
		setPreview({ row, projectName, source: "page" });
		void captureRendererEvent("ao.artifacts.recent_opened", { owner: "mine" });
	}, []);
	const previewSource = preview?.source;
	// Someone else's link opened for this account: listed under Recently opened,
	// for the account it opened for. Their own link, wherever they published it, is not.
	const recordSharedView = (shareView: CloudCpArtifactShareView, account: SharedViewAccount) => {
		if (shareView.you?.owner) return;
		const entry = recentFromView(shareView, new Date().toISOString());
		if (!entry) return;
		const result = useRecentlyOpenedStore.getState().record(recentStorageKey(account.baseUrl, account.userId), entry);
		if (result?.added && (previewSource === "link" || previewSource === "shared_with_me")) {
			void captureRendererEvent("ao.artifacts.recent_recorded", { source: previewSource, access: entry.access, evicted: result.evicted });
		}
	};
	const sharedOpenFailed = (reason: "not_found" | "error") => {
		if (previewSource === "recently_opened") void captureRendererEvent("ao.artifacts.recent_open_failed", { reason });
	};
	const previewLinkId = preview?.row.shared?.linkId;
	const unavailableAction = previewSource === "recently_opened" && previewLinkId && recentEntries.some((entry) => entry.linkId === previewLinkId) ? (
		<Button type="button" size="sm" variant="quiet" onClick={() => {
			removeRecent(previewLinkId);
			setPreview(null);
		}}>
			{t("artifacts.recentlyOpened.remove")}
		</Button>
	) : undefined;
	const showRecent = recentCards.length > 0;
	const emptyPage = !workspaceQuery.isLoading && !localFailed && !cloudFailed && !hasArtifacts && !showRecent;
	const listClass = view === "gallery" ? ARTIFACT_GRID_CLASS : "grid grid-cols-[minmax(0,1fr)] gap-1.5";
	const libraryList = (
		<ul ref={grid.listRef} aria-label={t("artifacts.title")} className={listClass}>
			<GridSpacer height={grid.before} />
			{cards.slice(grid.start, grid.end).map(({ row, projectName, placeName, local, owner: rowOwner, pinned }) => (
				<ArtifactCard key={artifactKey(row)} row={row} projectName={projectName} placeName={placeName} local={local} owner={rowOwner} pinned={pinned} view={view} previewLive={livePreviews.has(artifactKey(row))} onPreview={openPreview} selection={selectionFor(row, projectName)} />
			))}
			<GridSpacer height={grid.after} />
		</ul>
	);
	const recentList = (
		<ul aria-label={t("artifacts.recentlyOpened.title")} className={listClass}>
			{recentCards.map((item, index) => {
				const hiddenClass = view === "gallery" ? RECENT_PAST_ROW_CLASSES[index] : undefined;
				if ("entry" in item) {
					return (
						<ArtifactCard
							key={`recent:${item.entry.linkId}`}
							className={hiddenClass}
							row={item.row}
							projectName={t("artifacts.owner.shared")}
							placeName={t("artifacts.locationCloud")}
							local={false}
							owner="shared"
							pinned={false}
							view={view}
							previewLive={livePreviews.has(artifactKey(item.row))}
							sharedPreview
							onPreview={openRecentShared}
							selection={selectionFor(item.row, t("artifacts.owner.shared"))}
							openedAt={item.entry.openedAt}
							onRemove={removeRecent}
						/>
					);
				}
				const { card } = item;
				return (
					<ArtifactCard
						key={`recent:${artifactKey(card.row)}`}
						className={hiddenClass}
						row={card.row}
						projectName={card.projectName}
						placeName={card.placeName}
						local={card.local}
						owner={card.owner}
						pinned={card.pinned}
						view={view}
						// Its live preview, if any, is in Library below: the four-preview cap counts once.
						previewLive={false}
						onPreview={openRecentOwn}
						selection={selectionFor(card.row, card.projectName)}
						openedAt={new Date(item.time).toISOString()}
					/>
				);
			})}
		</ul>
	);

	return (
		<SessionFilesContext.Provider value={sessionFilesOf}>
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<Package className="size-icon-sm" aria-hidden="true" />}>{t("artifacts.title")}</PageTopbarTitle>} />
			<div className="shrink-0 pt-3 pr-4 pl-(--space-4_5)">
				<div className="flex min-h-control-md items-center gap-2">
					{hasArtifacts ? (
						<div role="group" aria-label={t("artifacts.location")} className="flex min-w-0 items-center gap-1">
							{locationOptions.map((option) => (
								<Button
									key={option.value ?? "all"}
									type="button"
									size="sm"
									variant="ghost"
									aria-pressed={location === option.value}
									onClick={() => setFilters({ location: option.value })}
								>
									{option.label}
									<span aria-hidden="true" className="tabular-nums text-passive">{locationCounts.get(option.value ?? "all") ?? 0}</span>
								</Button>
							))}
						</div>
					) : null}
					<div className="ms-auto flex shrink-0 items-center gap-0.5">
						{hasArtifacts ? (
							<>
								<ToolbarSearch label={t("artifacts.search")} query={query} onQueryChange={(value) => setFilters({ query: value })} />
								<DropdownMenu>
									<Tooltip>
										<TooltipTrigger asChild>
											<DropdownMenuTrigger asChild>
												<Button type="button" size="icon-sm" variant="quiet" aria-label={t("artifacts.filter")} data-active={filtering ? "true" : undefined}>
													<Filter aria-hidden="true" className="size-icon-sm" />
												</Button>
											</DropdownMenuTrigger>
										</TooltipTrigger>
										<TooltipContent side="bottom">{t("artifacts.filter")}</TooltipContent>
									</Tooltip>
									<DropdownMenuContent align="end" className="min-w-64" data-browser-native-overlay="true">
										<DropdownMenuSub>
											<FilterMenuRow label={t("artifacts.sortBy")} value={t(`artifacts.sort.${sort}`)} />
											<DropdownMenuSubContent className="min-w-44" data-browser-native-overlay="true">
												<DropdownMenuRadioGroup value={sort} onValueChange={(value) => setSort(value as ArtifactSort)}>
													{(["updated", "name"] as const).map((value) => (
														<DropdownMenuRadioItem key={value} value={value}>{t(`artifacts.sort.${value}`)}</DropdownMenuRadioItem>
													))}
												</DropdownMenuRadioGroup>
											</DropdownMenuSubContent>
										</DropdownMenuSub>
										<DropdownMenuSeparator />
										<DropdownMenuSub>
											<FilterMenuRow label={t("artifacts.filterOwner")} value={owner ? ownerLabel(owner) : t("artifacts.ownerAny")} />
											<DropdownMenuSubContent className="min-w-44" data-browser-native-overlay="true">
												<DropdownMenuRadioGroup value={owner ?? "any"} onValueChange={(value) => setFilters({ owner: value === "any" ? undefined : value as ArtifactOwner })}>
													<DropdownMenuRadioItem value="any">{t("artifacts.ownerAny")}</DropdownMenuRadioItem>
													{ARTIFACT_OWNERS.map((value) => (
														<DropdownMenuRadioItem key={value} value={value}>{ownerLabel(value)}</DropdownMenuRadioItem>
													))}
												</DropdownMenuRadioGroup>
											</DropdownMenuSubContent>
										</DropdownMenuSub>
										<DropdownMenuSub>
											<FilterMenuRow label={t("artifacts.filterProject")} value={chosen(selectedProjects.map(projectName), t("artifacts.allProjects"))} />
											<DropdownMenuSubContent className="max-h-[min(30rem,70vh)] min-w-52 overflow-y-auto" data-browser-native-overlay="true">
												<FilterOption checked={projectIds.length === 0} onToggle={() => setFilters({ projectIds: [] })}>{t("artifacts.allProjects")}</FilterOption>
												<DropdownMenuSeparator />
												{groups
													.filter((group) => !location || group.rows.some((row) => artifactLocation(row, group) === location))
													.map((group) => (
														<FilterOption key={group.id} checked={projectIds.includes(group.id)} onToggle={() => setFilters({ projectIds: toggled(projectIds, group.id) })}>
															<span className="truncate">{projectName(group)}</span>
														</FilterOption>
													))}
											</DropdownMenuSubContent>
										</DropdownMenuSub>
										<DropdownMenuSub>
											<FilterMenuRow label={t("artifacts.filterType")} value={chosen(types.map((value) => t(`artifacts.type.${value}`)), t("artifacts.allTypes"))} />
											<DropdownMenuSubContent className="min-w-48" data-browser-native-overlay="true">
												<FilterOption checked={types.length === 0} onToggle={() => setFilters({ types: [] })}>{t("artifacts.allTypes")}</FilterOption>
												<DropdownMenuSeparator />
												{ARTIFACT_TYPES.map((value) => (
													<FilterOption key={value} checked={types.includes(value)} onToggle={() => setFilters({ types: toggled(types, value) })}>{t(`artifacts.type.${value}`)}</FilterOption>
												))}
											</DropdownMenuSubContent>
										</DropdownMenuSub>
										<DropdownMenuSub>
											<FilterMenuRow label={t("artifacts.filterSharing")} value={chosen(sharings.map((value) => t(`artifacts.sharing.${value}`)), t("artifacts.allSharing"))} />
											<DropdownMenuSubContent className="min-w-48" data-browser-native-overlay="true">
												<FilterOption checked={sharings.length === 0} onToggle={() => setFilters({ sharings: [] })}>{t("artifacts.allSharing")}</FilterOption>
												<DropdownMenuSeparator />
												{ARTIFACT_SHARINGS.map((value) => (
													<FilterOption key={value} checked={sharings.includes(value)} onToggle={() => setFilters({ sharings: toggled(sharings, value) })}>{t(`artifacts.sharing.${value}`)}</FilterOption>
												))}
											</DropdownMenuSubContent>
										</DropdownMenuSub>
										<DropdownMenuSeparator />
										<FilterOption checked={pinnedOnly} onToggle={() => setFilters({ pinnedOnly: !pinnedOnly })}>{t("artifacts.pinned")}</FilterOption>
										{filtering ? (
											<>
												<DropdownMenuSeparator />
												<DropdownMenuItem onSelect={clearFilters}>{t("artifacts.clearFilters")}</DropdownMenuItem>
											</>
										) : null}
									</DropdownMenuContent>
								</DropdownMenu>
								{selecting ? null : (
									<Tooltip>
										<TooltipTrigger asChild>
											<Button type="button" size="icon-sm" variant="quiet"
												aria-label={t("artifacts.listView")}
												aria-pressed={view === "list"}
												onClick={() => setView(view === "list" ? "gallery" : "list")}
											>
												<List aria-hidden="true" className="size-icon-sm" />
											</Button>
										</TooltipTrigger>
										<TooltipContent side="bottom">{view === "list" ? t("artifacts.galleryView") : t("artifacts.listView")}</TooltipContent>
									</Tooltip>
								)}
							</>
						) : null}
						{selecting && hasArtifacts ? (
							<div role="group" aria-label={t("artifacts.selection")} className="ms-1 inline-flex shrink-0 items-center gap-1">
								<span aria-live="polite" className="px-1 text-control tabular-nums text-muted-foreground">
									{t("artifacts.selectedCount", { count: selectedRows.length })}
								</span>
								<Button type="button" size="sm" variant="quiet" disabled={selectableVisibleIds.length === 0} onClick={toggleAllVisible}>
									{t(allVisibleSelected ? "artifacts.deselectAll" : "artifacts.selectAll")}
								</Button>
								<Button type="button" size="sm" variant="destructive" disabled={selectedRows.length === 0} onClick={confirmBulkDelete}>
									<Trash2 aria-hidden="true" className="size-icon-sm" />
									{t("artifacts.deleteSelected")}
								</Button>
								<Button type="button" size="sm" variant="quiet" onClick={stopSelecting}>
									{t("artifacts.cancelSelection")}
								</Button>
							</div>
						) : (
							<>
								{hasArtifacts ? (
									<Tooltip>
										<TooltipTrigger asChild>
											<Button ref={selectButtonRef} type="button" size="icon-sm" variant="quiet" aria-label={t("artifacts.select")} onClick={() => setSelecting(true)}>
												<SelectMultiple aria-hidden="true" className="size-icon-sm" />
											</Button>
										</TooltipTrigger>
										<TooltipContent side="bottom">{t("artifacts.select")}</TooltipContent>
									</Tooltip>
								) : null}
								{emptyPage ? null : <CreateArtifactMenu
									workspaces={workspaces ?? []}
									create={createArtifact.create}
									pending={createArtifact.pending}
									label="new"
									align="end"
									triggerRef={createButtonRef}
									localDisabledReason={createArtifact.agentReady ? undefined : t("artifacts.noAgent.description")}
								/>}
							</>
						)}
					</div>
				</div>
				{localFailed ? (
					<div role="alert" className="mt-2 flex items-center gap-2 text-xs text-destructive">
						<span className="min-w-0 truncate">{t("artifacts.localLoadFailed")}</span>
						<Button type="button" size="sm" variant="quiet" onClick={retryLocal}>{t("artifacts.hostLoadRetry")}</Button>
					</div>
				) : null}
				{cloudFailed ? (
					<div role="alert" className="mt-2 flex items-center gap-2 text-xs text-destructive">
						<span className="min-w-0 truncate">{t("artifacts.cloudLoadFailed")}</span>
						<Button type="button" size="sm" variant="quiet" onClick={retryCloud}>{t("artifacts.hostLoadRetry")}</Button>
					</div>
				) : null}
				{failedHosts.map((host) => (
					<div key={host.hostId} role="alert" className="mt-2 flex items-center gap-2 text-xs text-destructive">
						<span className="min-w-0 truncate">{t("artifacts.hostLoadFailed", { host: host.label })}</span>
						<Button type="button" size="sm" variant="quiet" onClick={() => void remote.refetch()}>{t("artifacts.hostLoadRetry")}</Button>
					</div>
				))}
				{/* A failed shared list is said so, with a retry; the rest still shows. */}
				{sharedQuery.isError && (location === undefined || location === "cloud") ? (
					<div role="alert" className="mt-2 flex items-center gap-2 text-xs text-destructive">
						<span className="min-w-0 truncate">{t("artifacts.sharedLoadFailed")}</span>
						<Button type="button" size="sm" variant="quiet" onClick={() => void sharedQuery.refetch()}>{t("artifacts.hostLoadRetry")}</Button>
					</div>
				) : null}
				{hasArtifacts && filtering ? (
					<div className="mt-2 flex flex-wrap items-center gap-1.5">
						{([
							[t("artifacts.filterOwner"), owner ? [ownerLabel(owner)] : [], () => setFilters({ owner: undefined })],
							[t("artifacts.filterProject"), selectedProjects.map(projectName), () => setFilters({ projectIds: [] })],
							[t("artifacts.filterType"), types.map((value) => t(`artifacts.type.${value}`)), () => setFilters({ types: [] })],
							[t("artifacts.filterSharing"), sharings.map((value) => t(`artifacts.sharing.${value}`)), () => setFilters({ sharings: [] })],
						] as const).map(([label, values, clear]) => values.length > 0 ? (
							<FilterChip
								key={label}
								label={label}
								value={values.join(", ")}
								removeLabel={t("artifacts.removeFilter", { filter: `${label}: ${values.join(", ")}` })}
								onRemove={clear}
							/>
						) : null)}
						{pinnedOnly ? (
							<FilterChip
								label={t("artifacts.pinned")}
								removeLabel={t("artifacts.removeFilter", { filter: t("artifacts.pinned") })}
								onRemove={() => setFilters({ pinnedOnly: false })}
							/>
						) : null}
					</div>
				) : null}
			</div>
			<ScrollArea.Root asChild type="hover" scrollHideDelay={500}>
				<main className="relative min-h-0 flex-1 overflow-hidden">
					{/* Radix wraps the content in a display:table box that grows to its widest
					    row, so long names never truncate and push each row's time out of
					    view in a narrow panel; a block box keeps the rows to the panel's width. */}
					<ScrollArea.Viewport ref={fadeRef} className={cn("edge-fade [--edge-fade-end-size:0px] h-full w-full overscroll-contain focus-visible:outline-none [&>div]:block!", emptyPage && "[&>div]:h-full")}>
						<div className={cn("@container pt-3 pr-4 pb-4 pl-(--space-4_5)", emptyPage && "flex h-full flex-col")}>
							{workspaceQuery.isLoading ? (
								<p role="status" className="px-3 py-8 text-center text-sm text-muted-foreground">{t("artifacts.loading")}</p>
							) : !hasArtifacts && !showRecent && (localFailed || cloudFailed) ? null : !hasArtifacts && !showRecent ? (
								// A failed source keeps its error above; the drawing is for a truly empty list.
								<EmptyArtifacts className="flex-1 justify-center pb-empty-offset-y" illustration={failedHosts.length === 0 && !(sharedQuery.isError && (location === undefined || location === "cloud"))} triggerRef={createButtonRef} workspaces={workspaces ?? []} />
							) : showSections ? (
								<>
									{showRecent ? (
										<ArtifactsSection
											title={t("artifacts.recentlyOpened.title")}
											collapsed={recentFolded}
											onToggle={() => toggleSection(RECENT_SECTION_ID)}
											action={recentOthers.length > 0 ? (
												<Button type="button" size="sm" variant="quiet" onClick={() => setConfirmingRecentClear(true)}>
													{t("artifacts.recentlyOpened.clear")}
												</Button>
											) : null}
										>
											{recentList}
										</ArtifactsSection>
									) : null}
									{cards.length > 0 ? (
										<ArtifactsSection
											className={showRecent ? "mt-6" : undefined}
											title={t("artifacts.library.title")}
											collapsed={collapsedSections.includes(LIBRARY_SECTION_ID)}
											onToggle={() => toggleSection(LIBRARY_SECTION_ID)}
										>
											{libraryList}
										</ArtifactsSection>
									) : null}
								</>
							) : visibleGroups.length === 0 && location !== undefined && (localFailed || cloudFailed || failedHosts.length > 0) ? null : visibleGroups.length === 0 ? (
								<div className="flex flex-col items-center gap-1 py-16 text-center">
									<p className="text-control font-medium text-foreground">{t("artifacts.noMatches")}</p>
									<Button variant="quiet" size="sm" onClick={clearFilters}>
										{t("artifacts.clearFilters")}
									</Button>
								</div>
							) : (
								libraryList
							)}
						</div>
					</ScrollArea.Viewport>
					<ScrollArea.Scrollbar orientation="vertical" className="z-10 flex w-2 touch-none select-none p-0.5">
						<ScrollArea.Thumb className="relative flex-1 rounded-full bg-[color-mix(in_srgb,var(--color-scrollbar)_42%,transparent)] hover:bg-[color-mix(in_srgb,var(--color-scrollbar)_56%,transparent)]" />
					</ScrollArea.Scrollbar>
				</main>
			</ScrollArea.Root>
			<ArtifactPreviewModal
				artifact={previewRow}
				sessionArtifacts={previewSessionFiles}
				projectName={preview?.projectName ?? ""}
				onClose={() => setPreview(null)}
				onSharedViewed={recordSharedView}
				onSharedFailed={sharedOpenFailed}
				sharedUnavailableAction={unavailableAction}
			/>
			<ConfirmDialog
				confirmLabel={t("artifacts.recentlyOpened.clear")}
				description={t("artifacts.recentlyOpened.clearConfirmDescription")}
				onConfirm={clearRecent}
				onOpenChange={setConfirmingRecentClear}
				open={confirmingRecentClear}
				title={t("artifacts.recentlyOpened.clearConfirmTitle")}
			/>
			<ConfirmDialog
				busy={bulkDelete.isPending}
				confirmLabel={t("artifacts.bulkDeleteConfirm", { count: selectedRows.length })}
				description={selectedPublished > 0
					? `${t("artifacts.bulkDeleteDescription")} ${t("artifacts.bulkDeletePublished", { count: selectedPublished })}`
					: t("artifacts.bulkDeleteDescription")}
				destructive
				error={bulkDelete.error?.message ?? null}
				onCloseAutoFocus={handleBulkDeleteCloseAutoFocus}
				onConfirm={() => bulkDelete.mutate(selectedRows)}
				onOpenChange={setConfirmingBulkDelete}
				open={confirmingBulkDelete}
				title={t("artifacts.bulkDeleteTitle", { count: selectedRows.length })}
			>
				<ul aria-label={t("artifacts.selection")} className="space-y-0.5 text-control text-foreground">
					{selectedRows.slice(0, MAX_CONFIRM_NAMES).map((row) => <li key={artifactKey(row)} className="truncate">{artifactTitle(row.name)}</li>)}
					{selectedRows.length > MAX_CONFIRM_NAMES ? (
						<li className="text-muted-foreground">{t("artifacts.bulkDeleteMore", { count: selectedRows.length - MAX_CONFIRM_NAMES })}</li>
					) : null}
				</ul>
			</ConfirmDialog>
		</div>
		</SessionFilesContext.Provider>
	);
}

/**
 * One section of the All view: a quiet sentence-case title that folds it
 * away (remembered with collapsedSections), and an optional action at the end
 * of its line.
 */
function ArtifactsSection({ title, collapsed, onToggle, action, className, children }: {
	title: string;
	collapsed: boolean;
	onToggle: () => void;
	action?: ReactNode;
	className?: string;
	children: ReactNode;
}) {
	const contentId = useId();
	return (
		<section aria-label={title} className={className}>
			<div className="mb-2 flex min-h-control-sm items-center gap-2">
				<Button
					type="button"
					size="sm"
					variant="quiet"
					aria-controls={contentId}
					aria-expanded={!collapsed}
					className="-ms-2 gap-1 text-muted-foreground"
					onClick={onToggle}
				>
					{collapsed ? <ChevronRight aria-hidden="true" className="size-icon-sm" /> : <ChevronDown aria-hidden="true" className="size-icon-sm" />}
					<span className="text-control font-medium">{title}</span>
				</Button>
				{action ? <div className="ms-auto flex shrink-0 items-center">{action}</div> : null}
			</div>
			<div id={contentId} hidden={collapsed}>{collapsed ? null : children}</div>
		</section>
	);
}

/** A remote host's project name with the host's, so equal names on two machines tell apart. */
function withHostLabel(name: string, hostLabel: string | false | undefined): string {
	return hostLabel ? `${name} · ${hostLabel}` : name;
}

/** A filter-menu row that opens its options to the side, showing the current value. */
function FilterMenuRow({ label, value }: { label: string; value: string }) {
	return (
		<DropdownMenuSubTrigger>
			<span className="flex-1 text-foreground">{label}</span>
			<span className="max-w-36 truncate ps-4">{value}</span>
		</DropdownMenuSubTrigger>
	);
}

/** `values` with `value` added, or removed when it is already there. */
function toggled<T>(values: readonly T[], value: T): readonly T[] {
	return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

/**
 * One value of a filter. Choosing it keeps the menu open, so several values,
 * in one filter or several, are picked in one go.
 */
function FilterOption({ checked, onToggle, children }: { checked: boolean; onToggle: () => void; children: ReactNode }) {
	return (
		<DropdownMenuCheckboxItem checked={checked} onCheckedChange={onToggle} onSelect={(event) => event.preventDefault()}>
			{children}
		</DropdownMenuCheckboxItem>
	);
}

/**
 * One artifact in the list or the gallery: its name, project and session,
 * Published mark and last change, with Pin, Open in session and its menu.
 * Opening it previews the file on this page; while selecting it toggles.
 */
// Memoized: a row scrolling into view re-renders the list, and only the new cards need to render.
const ArtifactCard = memo(function ArtifactCard({ row, projectName, placeName, local, owner, pinned, view, previewLive = true, onPreview, selection, className, openedAt, onRemove, sharedPreview }: {
	row: ArtifactRow;
	projectName: string;
	placeName: string;
	/** On this machine: the gallery's card leaves the place out, as it does "Yours". */
	local: boolean;
	owner: ArtifactOwner;
	pinned: boolean;
	view: ArtifactViewMode;
	previewLive?: boolean;
	onPreview: (row: ArtifactRow, projectName: string) => void;
	selection?: ArtifactCardSelection;
	className?: string;
	/** Under Recently opened: when it was last opened here, shown instead of its last change. */
	openedAt?: string;
	/** Takes someone else's link off Recently opened, by its link ID. */
	onRemove?: (linkId: string) => void;
	/** Someone else's link drawn live from its file host in the gallery (Recently opened). */
	sharedPreview?: boolean;
}) {
	const { t } = useTranslation();
	const id = savedArtifactKey(row);
	const togglePinnedArtifact = useArtifactsViewStore((state) => state.togglePinnedArtifact);
	const share = useArtifactShareFile(row);
	const sessionFilesOf = useContext(SessionFilesContext);
	const pathShared = !row.kept && notesPathShared(row, sessionFilesOf(row));
	const requestWorkspaceFileOpen = useUiStore((state) => state.requestWorkspaceFileOpen);
	const navigateToSession = useNavigateToSession();
	const startSession = useStartSessionFromArtifact();
	const KindIcon = artifactFileIcon(row);
	const selectionDescriptionId = useId();
	const context = artifactContext(t, row, placeName, owner);
	const sharedLinkId = row.shared?.linkId;
	const removeButton = onRemove && sharedLinkId ? (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					type="button"
					size="icon-sm"
					variant="quiet"
					aria-label={t("artifacts.recentlyOpened.remove")}
					className="bg-[var(--solid-bg-secondary,var(--color-bg-secondary))] hover:bg-[var(--solid-accent,var(--accent))] dark:hover:bg-[var(--solid-accent,var(--accent))] transition-none duration-0 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-hover/artifact:opacity-100 group-focus-within/artifact:opacity-100"
					onClick={() => onRemove(sharedLinkId)}
				>
					<X aria-hidden="true" className="size-icon-sm" />
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{t("artifacts.recentlyOpened.remove")}</TooltipContent>
		</Tooltip>
	) : null;
	const time = openedAt ?? row.updatedAt;

	const open = () => {
		onPreview(row, projectName);
	};
	// A kept file has no session to open; a new one can start from it.
	const openInSession = () => {
		if (row.kept) {
			void startSession(row);
			return;
		}
		requestWorkspaceFileOpen(row.sessionId, row.path, row.hostId, "artifact");
		navigateToSession(row.projectId, row.sessionId, row.hostId ?? LOCAL_HOST);
	};

	if (view === "list") {
		const toggle = selection && !selection.disabledReason ? selection.onToggle : undefined;
		return (
			<li className={className}>
				{/* Name and context truncate; the Published mark, the time and the
				    actions never shrink, so the time stays visible in a narrow
				    panel. The actions keep their space while hidden, so hovering
				    a row moves nothing. Below @3xl the context drops under the
				    name; below @lg Pin and Open in session live in the ⋯ menu. */}
				<div className={cn(
					// The hovered row stacks the interactive layer on the hover surface:
					// the hover surface alone is only a shade off the row's own.
					"group/artifact relative flex min-h-12 items-center gap-3 rounded-md bg-card py-1.5 ps-4 pe-2 transition-none hover:bg-accent focus-within:bg-accent @max-3xl:min-h-14",
					"before:pointer-events-none before:absolute before:inset-0 before:rounded-md hover:before:bg-interactive-active focus-within:before:bg-interactive-active",
					selection?.selected && "ring-2 ring-primary",
				)}>
					{selection ? <span id={selectionDescriptionId} className="sr-only">{selection.description}</span> : null}
					{selection ? (
						<Checkbox
							aria-describedby={selectionDescriptionId}
							aria-label={selection.label}
							checked={selection.selected}
							className="relative z-[2] transition-none duration-0"
							disabled={Boolean(selection.disabledReason)}
							onCheckedChange={toggle}
							title={selection.disabledReason}
						/>
					) : null}
					<Pressable
						aria-disabled={Boolean(selection?.disabledReason) || undefined}
						className="flex min-w-0 flex-1 items-center gap-3 self-stretch after:absolute after:inset-0 after:z-[1] after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring/60"
						data-telemetry-id={selection ? undefined : "artifacts.open"}
						onClick={selection ? toggle : open}
						title={selection?.disabledReason ?? `${projectName} · ${row.sessionTitle} · ${row.path}`}
						{...(selection ? { tabIndex: -1, "aria-hidden": true } : {})}
					>
						<KindIcon aria-hidden="true" className="relative z-[1] size-icon-sm shrink-0 text-muted-foreground" />
						<span className="relative z-[1] flex min-w-0 flex-1 flex-col @3xl:flex-row @3xl:items-baseline @3xl:gap-2.5">
							<span className="flex min-w-0 items-center gap-1.5 @3xl:max-w-[60%] @3xl:shrink-0">
								{pinned ? (
									<span role="img" aria-label={t("artifacts.pinned")} className="inline-flex shrink-0 text-passive">
										<Pin aria-hidden="true" className="size-icon-xs" />
									</span>
								) : null}
								<span className="min-w-0 truncate text-control font-medium text-foreground">{artifactTitle(row.name)}</span>
							</span>
							<span className="min-w-0 truncate text-xs text-muted-foreground">{[artifactTypeLabel(t, row), context].filter(Boolean).join(" · ")}</span>
						</span>
					</Pressable>
					<div className="relative z-[2] flex shrink-0 items-center gap-3">
						{/* Empty for an unshared artifact, so every row's time lines up. */}
						<span className="inline-flex size-icon-sm items-center justify-center">
							<ArtifactShareMark row={row} iconClassName="size-icon-sm" />
						</span>
						{/* "14h ago", and "Updated 14h ago" while the row is hovered or focused.
						    A title, not a Tooltip: one per row costs too much to mount in a long list. */}
						<time dateTime={time} title={new Date(time).toLocaleString()} className="min-w-14 whitespace-nowrap text-right text-xs tabular-nums text-passive group-hover/artifact:text-foreground group-focus-within/artifact:text-foreground">
							<span className="@lg:group-hover/artifact:hidden @lg:group-focus-within/artifact:hidden">{formatTimeCompact(time)}</span>
							<span className="hidden @lg:group-hover/artifact:inline @lg:group-focus-within/artifact:inline">{openedAt ? t("artifacts.recentlyOpened.openedAgo", { time: formatTimeCompact(time) }) : t("shell.updatedAt", { time: formatTimeCompact(time) })}</span>
						</time>
					</div>
					{selection ? null : <div className={cn("relative z-[2] flex shrink-0 items-center gap-1", !removeButton && "@max-lg:[&>button]:hidden")}>
						{removeButton}
						{row.bundle || row.shared ? null : <DeferredArtifactActionsMenu
							artifact={row}
							hostId={row.hostId}
							notesPathShared={pathShared}
							session={{ id: row.sessionId, cloud: row.cloud }}
							iconOnly
							share={share}
							onOpenInSession={openInSession}
							startsSession={Boolean(row.kept)}
							pinned={pinned}
							onTogglePin={() => togglePinnedArtifact(id)}
							className="bg-[var(--solid-bg-secondary,var(--color-bg-secondary))] hover:bg-[var(--solid-accent,var(--accent))] dark:hover:bg-[var(--solid-accent,var(--accent))] transition-none duration-0 [@media(hover:hover)]:opacity-0 group-hover/artifact:opacity-100 group-focus-within/artifact:opacity-100 data-[state=open]:opacity-100"
						/>}
					</div>}
				</div>
			</li>
		);
	}

	return (
		<ArtifactGalleryCard
			row={row}
			className={className}
			previewLive={previewLive}
			context={artifactContext(t, row, local ? "" : placeName, owner === "mine" ? undefined : owner)}
			details={context}
			onPreview={open}
			selection={selection}
			openedAt={openedAt}
			sharedPreview={sharedPreview}
			actions={selection ? null : removeButton ?? (row.bundle || row.shared ? null : (
				<DeferredArtifactActionsMenu
					artifact={row}
					hostId={row.hostId}
					notesPathShared={pathShared}
					session={{ id: row.sessionId, cloud: row.cloud }}
					iconOnly
					share={share}
					onOpenInSession={openInSession}
					startsSession={Boolean(row.kept)}
					pinned={pinned}
					onTogglePin={() => togglePinnedArtifact(id)}
					className="bg-[var(--solid-bg-secondary,var(--color-bg-secondary))] hover:bg-[var(--solid-accent,var(--accent))] dark:hover:bg-[var(--solid-accent,var(--accent))] transition-none duration-0 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100"
				/>
			))}
		/>
	);
});

function EmptyArtifacts({ workspaces, illustration = true, className, triggerRef }: { workspaces: readonly WorkspaceSummary[]; illustration?: boolean; className?: string; triggerRef?: RefObject<HTMLElement | null> }) {
	const { t } = useTranslation();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const { agentReady, create, pending } = useCreateArtifactSession();
	const hasCloudProject = workspaces.some((workspace) => workspace.kind === CLOUD_PROJECT_KIND && Boolean(workspace.cloudOrgId));

	// Without a local agent a cloud project, which runs its own, can still start one.
	if (!agentReady && !hasCloudProject) {
		return (
			<EmptyState
				actions={<Button ref={triggerRef ? (node) => { triggerRef.current = node; } : undefined} variant="primary" size="sm" onClick={() => openGlobalSettings("harness")}>{t("artifacts.noAgent.action")}</Button>}
				className={className}
				description={t("artifacts.noAgent.description")}
				title={t("artifacts.noAgent.title")}
			/>
		);
	}
	return (
		<EmptyState
			actions={(
				<CreateArtifactMenu
					workspaces={workspaces}
					create={create}
					pending={pending}
					align="center"
					triggerRef={triggerRef}
					localDisabledReason={agentReady ? undefined : t("artifacts.noAgent.description")}
				/>
			)}
			className={className}
			description={t("artifacts.empty.description")}
			scene={illustration ? "artifacts" : undefined}
			title={t("artifacts.empty.title")}
		/>
	);
}

/**
 * The Create artifact trigger and its Scratchpad / project menu. The empty
 * state and the list header share it so both start the same session.
 */
function CreateArtifactMenu({
	workspaces,
	create,
	pending,
	label = "create",
	align,
	className,
	localDisabledReason,
	triggerRef,
}: {
	workspaces: readonly WorkspaceSummary[];
	create: (projectId?: string, cloudOrgId?: string) => Promise<void>;
	pending: boolean;
	label?: "create" | "new";
	align: "center" | "end";
	className?: string;
	/** Why Scratchpad and local projects cannot start a session; cloud projects run their own agent. */
	localDisabledReason?: string;
	triggerRef?: RefObject<HTMLElement | null>;
}) {
	const { t } = useTranslation();
	const projectAvatars = useProjectAvatars(workspaces);
	// Cloud workspaces are listed only when the control plane keeps artifacts.
	const projects = workspaces.filter(
		(workspace) =>
			workspace.id !== STANDALONE_WORKSPACE_ID &&
			!workspace.hostId &&
			(workspace.kind !== CLOUD_PROJECT_KIND || Boolean(workspace.cloudOrgId)),
	);
	const localBlocked = Boolean(localDisabledReason);
	const hasCloudProject = projects.some((project) => project.kind === CLOUD_PROJECT_KIND);
	const disabledReason = localBlocked && !hasCloudProject ? localDisabledReason : undefined;
	const disabled = pending || Boolean(disabledReason);
	const setButtonRef = disabledReason || !triggerRef ? undefined : (node: HTMLButtonElement | null) => { triggerRef.current = node; };
	const trigger =
		label === "new" ? (
			<Button ref={setButtonRef} loading={pending} type="button" size="icon-sm"
				variant="quiet"
				className={className}
				disabled={disabled}
				aria-label={pending ? t("artifacts.creating") : t("artifacts.new")}
			>
				<Plus aria-hidden="true" className="size-icon-sm" />
			</Button>
		) : (
			<Button ref={setButtonRef} loading={pending} loadingLabel={t("artifacts.creating")} size="sm" className={className} disabled={disabled}>
				{t("artifacts.create")}
				<ChevronDown aria-hidden="true" className="size-icon-sm" />
			</Button>
		);
	if (disabledReason) {
		return (
			<Tooltip>
				<TooltipTrigger asChild>
					<span ref={triggerRef} tabIndex={0} className="inline-flex rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
						{trigger}
					</span>
				</TooltipTrigger>
				<TooltipContent>{disabledReason}</TooltipContent>
			</Tooltip>
		);
	}
	return (
		<DropdownMenu>
			{label === "new" ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
					</TooltipTrigger>
					<TooltipContent side="bottom">{t("artifacts.new")}</TooltipContent>
				</Tooltip>
			) : (
				<DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
			)}
			<DropdownMenuContent align={align} className="min-w-56">
				{/* Says why Scratchpad and local projects are disabled while cloud ones are not. */}
				{localBlocked ? <DropdownMenuLabel className="max-w-64 text-xs font-normal text-muted-foreground">{localDisabledReason}</DropdownMenuLabel> : null}
				<DropdownMenuItem disabled={localBlocked} onSelect={() => void create()}>
					<File aria-hidden="true" className="size-icon-sm" />
					{t("standalone.workspaceName")}
				</DropdownMenuItem>
				{projects.length > 0 ? <DropdownMenuSeparator /> : null}
				{projects.map((project) => (
					<DropdownMenuItem
						key={project.id}
						disabled={localBlocked && project.kind !== CLOUD_PROJECT_KIND}
						onSelect={() => void create(project.id, project.kind === CLOUD_PROJECT_KIND ? project.cloudOrgId : undefined)}
					>
						<ArtifactProjectIcon avatarUrl={projectAvatars.get(projectAvatarKey(project))} workspace={project} />
						<span className="truncate">{project.name}</span>
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** The session of a row, as unpublishing names it. */
function rowSession(row: ArtifactRow) {
	return { id: row.sessionId, cloud: row.cloud, hostId: row.hostId, workspaceId: row.projectId };
}

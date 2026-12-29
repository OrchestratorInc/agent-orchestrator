import { annotationSource, branchKey } from "../lib/files-review-selection";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { type Query, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
	Folders,
	FolderTree,
	GitCompareArrows,
	Maximize2,
	Minimize2,
 Columns2,
 Rows3,
 ListChevronsDownUp,
 ListChevronsUpDown,
 SlidersHorizontal,
	Search,
} from "@/components/app-icons";
import {
	sessionSourceFileQueryOptions,
	sessionWorkspaceFilesQueryKey,
	sessionWorkspaceFilesQueryOptions,
	clearMissingWorkspace,
	isMissingWorkspaceError,
	isWorkspaceNotFoundError,
	type FilesSource,
	type WorkspaceFilesResponse,
	useWorkspaceFileConnectionState,
	workspaceFilesRefetchInterval,
} from "../hooks/useSessionWorkspaceFiles";
import { useFilesReviewSelection } from "../hooks/useFilesReviewSelection";
import { EmptyState } from "./EmptyState";
import { subscribeWorkspaceFileChanges } from "../lib/workspace-file-events";
import { buildChangedOnlyTree, buildWorkspaceFileTree, sessionWorkspaceTreeQueryOptions, type TreeNode } from "../hooks/useSessionWorkspaceTree";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import { setDiffViewOption, useDiffViewOptions } from "../lib/diff-view-options";
import type { WorkspaceSession } from "../types/workspace";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSwitchItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { useUiStore } from "../stores/ui-store";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Pressable } from "./ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "./ui/resizable";

import { useFilesActionsHost, useFilesTopbarHost } from "./files-topbar-host";
import { DiffLayoutIcon } from "./icons/DiffLayoutIcon";
import { FileTree, FileTreeSkeleton, type FileTreeFailure } from "./FileTree";
import { FileContentPane, type FileOpenOptions, type FileViewMode } from "./FileContentPane";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";
import { WorkspaceReviewPane } from "./diffs/WorkspaceReviewPane";
import { ReviewChangesMenu } from "./diffs/ReviewChangesMenu";
import { ReviewBranchMenu } from "./diffs/ReviewBranchMenu";
import { markFileViewerPerformance } from "../lib/file-viewer-performance";
import { cloudHostOrg, sessionUiKey } from "../lib/hosts";
import { manifestPollingStopped } from "../lib/workspace-manifest-poll";
import { isSvgPath } from "../lib/image-files";
import type { ProjectKind } from "../types/workspace";

const WORKSPACE_SOURCE: FilesSource = { kind: "workspace" };

function hasReviewableChanges(manifest: WorkspaceFilesResponse): boolean {
	const { sections } = manifest;
	return manifest.files.some((file) => file.status !== "unmodified")
		|| [sections.uncommitted, sections.staged, sections.unstaged, sections.untracked, sections.committed].some((section) => (section?.length ?? 0) > 0);
}

export type FilesPanelMode = "changes" | "files";

type SessionFileExplorerProps = {
	sessionId: string;
	hostId?: string;
	isMaximized?: boolean;
	/**
	 * Pins the explorer to one view for a sidebar that gives each its own tab:
	 * "changes" is the review alone, "files" the tree alone, and neither draws
	 * the toggle between them. Unset, the explorer holds both behind its toggle.
	 */
	mode?: FilesPanelMode;
	/** With `mode` set: the explorer asks for the other view (its tab) instead of switching itself. */
	onModeChange?: (mode: FilesPanelMode) => void;
	onOpenFile?: (path: string, options?: FileOpenOptions) => void;
	onSplitChange?: (split: boolean) => void;
	onToggleMaximized?: (next: boolean) => void;
	/** Which Git scopes and branches the review offers; undefined while unknown. */
	projectKind?: ProjectKind;
	/** The session's branch, shown on the branch picker before its list loads. */
	checkedOutBranch?: string;
	/** For the PR comments drawn on their lines; without it the review shows none. */
	session?: WorkspaceSession;
	split?: boolean;
	/** The session's worktree is still being made, so there is nothing to read yet. */
	workspacePending?: boolean;
	/** False while a Cloud session's worker cannot answer: nothing is read, and what was read stays. */
	workspaceReady?: boolean;
	staleNotice?: { message: string; action?: ReactNode };
	/** "View in diff": the review thread to bring into view. */
	threadRequest?: { threadId: string; key: number };
	onThreadRequestHandled?: () => void;
	/** The review can't show the requested thread; the caller opens its file at its line instead. */
	onThreadRequestMissed?: (key: number) => void;
};

/**
 * Until a starting session publishes its worktree, every workspace read
 * answers 404, so the explorer and its queries wait instead of showing it as
 * a failure. They mount once the worktree exists.
 */
export function SessionFileExplorer({ workspacePending = false, ...props }: SessionFileExplorerProps) {
	const { t } = useTranslation();
	if (workspacePending) return <PanelMessage>{t("files.workspacePending")}</PanelMessage>;
	return <SessionFileExplorerContent {...props} />;
}

function SessionFileExplorerContent({
	sessionId,
	hostId,
	isMaximized = false,
	mode,
	onModeChange,
	onOpenFile,
	onSplitChange,
	onToggleMaximized,
	projectKind,
	checkedOutBranch,
	session,
	split: controlledSplit,
	threadRequest,
	onThreadRequestHandled,
	onThreadRequestMissed,
	workspaceReady = true,
	staleNotice,
}: Omit<SessionFileExplorerProps, "workspacePending">) {
	const { t } = useTranslation();
	const [filter, setFilter] = useState("");
	const [filterOpen, setFilterOpen] = useState(false);
	const [treeEmpty, setTreeEmpty] = useState(false);
	const [treeFailure, setTreeFailure] = useState<FileTreeFailure>();
	const reportTreeEmpty = useCallback((empty: boolean, failure?: FileTreeFailure) => {
		setTreeEmpty(empty);
		setTreeFailure(failure);
	}, []);
 const filtersBySource=useRef(new Map<string,string>());
	const [internalSplit, setInternalSplit] = useState(() => window.localStorage.getItem("ao.files.diffStyle") === "split");
	const split = controlledSplit ?? internalSplit;
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	// Maximized, the review pane's edit/preview actions open the file in this
	// view's own preview (the center pane is hidden behind the overlay).
	const [previewRequest, setPreviewRequest] = useState<(FileOpenOptions & { key: number }) | null>(null);
	const filesTopbarHost = useFilesTopbarHost();
	const filesActionsHost = useFilesActionsHost();
	// The review owns collapsed paths; the toolbar requests a toggle-all action.
	const [reviewAllCollapsed, setReviewAllCollapsed] = useState(false);
	const [collapseRequest, setCollapseRequest] = useState<{ expand: boolean; key: number }>();
	const [treeOpen, setTreeOpen] = useState(true);
	const uiKey = sessionUiKey(sessionId, hostId);
	const queryClient = useQueryClient();
	const connectionState = useWorkspaceFileConnectionState(sessionId, hostId);
	useLayoutEffect(() => markFileViewerPerformance("files-shell-painted"), []);

	const storedChangedOnly = useUiStore((state) => state.inspectorSessions[uiKey]?.filesChangedOnly ?? true);
	const storeFilesChangedOnly = useUiStore((state) => state.setFilesChangedOnly);
	const changedOnly = mode ? mode === "changes" : storedChangedOnly;
	const setFilesChangedOnly = (key: string, next: boolean) => {
		if (!mode) storeFilesChangedOnly(key, next);
		else if (next !== changedOnly) onModeChange?.(next ? "changes" : "files");
	};

	const filesQuery = useQuery({
		...sessionWorkspaceFilesQueryOptions(sessionId, t("files.error.loadWorkspace"), hostId),
		enabled: workspaceReady,
		...(cloudHostOrg(hostId) ? {} : {
			refetchInterval: (query: Query<WorkspaceFilesResponse>) => isMissingWorkspaceError(query.state.error)
				? false : workspaceFilesRefetchInterval(connectionState, Boolean(query.state.data?.degraded)),
		}),
	});
	const pollingStopped = Boolean(cloudHostOrg(hostId)) && manifestPollingStopped(queryClient.getQueryCache().find({ queryKey: sessionWorkspaceFilesQueryKey(sessionId, hostId), exact: true }));
	useLayoutEffect(() => {
		if (filesQuery.data) markFileViewerPerformance("manifest-ready");
	}, [filesQuery.data?.workspaceVersion]);
	const filesData = filesQuery.data;
	const review = useFilesReviewSelection({
		sessionId,
		hostId,
		manifest: filesData,
		projectKind,
		checkedOutBranch,
		// A preview of the old branch's file would be stale.
		onBranchChange: () => {
			setPreviewRequest(null);
			setSelectedPath(null);
		},
	});
	const branch = review.target.branch;
 const filterKey=`${uiKey}:${branchKey(branch)}`;
 useEffect(()=>setFilter(filtersBySource.current.get(filterKey) ?? ""),[filterKey]);
	// Browsing and file opening preserve this review source.
	const onOtherBranch = branch.kind !== "checked_out";
	const annotation = useFileAnnotation(sessionId, { hostId, source: annotationSource(branch) });
	const changedOnlyData = useMemo(
		() => (filesData ? buildChangedOnlyTree(filesData.files) : []),
		[filesData],
	);
	const hasChanges = filesData ? hasReviewableChanges(filesData) : false;
	// Its own tab shows the review even with nothing to review, which then says so.
	const showChanges = mode ? changedOnly : changedOnly && (!filesData || hasChanges || onOtherBranch);
 const source = review.target.source ?? WORKSPACE_SOURCE;
	const splitView = !showChanges && isMaximized;
	const showChangesTrigger = mode !== "files" && Boolean(filesData) && (hasChanges || onOtherBranch);
	const branchMenu = review.branchMenu;

	useEffect(() => {
		setSelectedPath(null);
		setFilter("");
	}, [uiKey]);
	// Nothing to review on the checked-out branch (its PR merged, say): no review
	// draws to show a requested thread, so the caller opens its file at its line.
	const noReview = Boolean(filesData) && !hasChanges && !onOtherBranch;
	const missedThreadKey = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (!noReview || !threadRequest || threadRequest.key === missedThreadKey.current) return;
		missedThreadKey.current = threadRequest.key;
		onThreadRequestHandled?.();
		onThreadRequestMissed?.(threadRequest.key);
	}, [noReview, onThreadRequestHandled, onThreadRequestMissed, threadRequest]);

	useEffect(() => subscribeWorkspaceFileChanges(sessionId, queryClient, hostId), [queryClient, sessionId, hostId]);
	useEffect(() => {
		window.localStorage.setItem("ao.files.diffStyle", split ? "split" : "unified");
	}, [split]);

	// Give the hovered/focused row a short head start, without issuing a
	// request for every row the pointer crosses or competing with a busy read.
	const prefetchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const prefetchBusy = useRef(false);
	useEffect(() => () => {
		if (prefetchTimer.current) clearTimeout(prefetchTimer.current);
	}, [uiKey]);
	const prefetchPath = useCallback((node: TreeNode) => {
		if (prefetchTimer.current) clearTimeout(prefetchTimer.current);
		prefetchTimer.current = setTimeout(() => {
			prefetchTimer.current = undefined;
			if (prefetchBusy.current) return;
			prefetchBusy.current = true;
			const request = node.type === "dir"
				? queryClient.prefetchQuery({ ...sessionWorkspaceTreeQueryOptions(sessionId, node.path, undefined, hostId,source), staleTime: 5_000 })
				: queryClient.prefetchQuery({ ...sessionSourceFileQueryOptions(sessionId,source,node.path,undefined,"combined",undefined,"",hostId), staleTime: 5_000 });
			void request.finally(() => { prefetchBusy.current = false; });
		}, 100);
	}, [queryClient, sessionId, hostId,source]);

	const handleSelectPath = (node: TreeNode) => {
		if (isMaximized && node.path === selectedPath) return;
		setPreviewRequest(null);
		setSelectedPath(node.path);
		if (!isMaximized) onOpenFile?.(node.path, { ...(source.kind === "snapshot" ? {source}:{}), mode: isSvgPath(node.path) ? "rendered" : "file" });
	};
	const handleViewChange = (next: boolean) => {
		setPreviewRequest(null);
		setSelectedPath(null);
		setFilesChangedOnly(uiKey, next);
	};
	const openInMaximizedPreview = (path: string, options?: FileOpenOptions) => {
		setPreviewRequest((current) => ({ ...options, key: (current?.key ?? 0) + 1 }));
		setSelectedPath(path);
		setFilesChangedOnly(uiKey, false);
	};
	const openPreviewInCenter = (mode: FileViewMode, editing = false) => {
		if (!selectedPath || !onOpenFile) return;
		onToggleMaximized?.(false);
		onOpenFile(selectedPath, {
			...previewRequest,
			source: previewRequest?.source ?? source,
			previousPath: previewRequest?.previousPath ?? selectedPreviousPath,
			mode,
			editing,
		});
	};
	// Only a center tab asks before unsaved Cloud text is dropped.
	const editsInCenter = Boolean(onOpenFile && cloudHostOrg(hostId));

	const treeSelectedPath = selectedPath;
	const selectedPreviousPath = filesData?.files.find((file) => file.path === selectedPath)?.previousPath;

	// Both live and historical sources support complete repository browsing.
	const hasViewTabs = !mode && (hasChanges || onOtherBranch);
	const setLayout = (next: boolean) => {
		if (controlledSplit === undefined) setInternalSplit(next);
		onSplitChange?.(next);
	};
	// Unified/split applies wherever a diff shows: the Changes review and the
	// preview beside the tree. A review with no files has nothing to lay out or
	// collapse, so both go until it has some; while it loads they stay put.
	const reviewHasFiles = review.target.state === "pending" || (review.target.files?.length ?? 0) > 0;
	// Beside the tree only the maximized preview can show a diff, and only of a
	// changed file (any file of another branch's snapshot may differ). Docked,
	// the tree opens plain files in the centre, whose diffs keep the layout last
	// picked in the Changes view.
	const previewHasDiff = splitView && selectedPath !== null
		&& (source.kind === "snapshot" || Boolean(filesData?.files.some((file) => file.path === selectedPath && file.status !== "unmodified")));
	const showLayout = showChanges ? reviewHasFiles : previewHasDiff;
	const showCollapse = showChanges && Boolean(filesData) && reviewHasFiles;
	// With the filter and maximize in a top bar, the header holds only the
	// pickers and the view controls. A session with nothing to review (no
	// changes, no pull request, no other branch picked) drops the whole row and
	// shows just the tree. Until the manifest and the branch list say so, the
	// row is kept and a review never jumps.
	// A tab of its own keeps the row only for what it would hold: the tree's
	// branch picker and the maximized preview's controls, or the review's pickers.
	const showHeader = !filesTopbarHost || !filesData
		|| (mode === "files" ? Boolean(branchMenu) || splitView : mode === "changes" ? hasChanges || onOtherBranch || review.hasPullRequest !== false : hasViewTabs || review.hasPullRequest !== false);
	const showTreeToggle = showHeader && splitView && !hasViewTabs;
	// Without the header nothing can reopen a hidden tree, so it always shows.
	const treeShown = treeOpen || !showHeader;
	// A typed filter keeps the split, so the tree's own failure sits under a filter that still clears.
	const emptyOverlay = treeShown && treeEmpty && selectedPath === null && filter.trim() === "";
	// Maximized, the Changes review gets a rail of just its changed files, like
	// the All files tree beside the preview; picking one scrolls to its diff.
	const reviewFiles = review.target.files;
	const reviewTreeData = useMemo(() => buildWorkspaceFileTree(reviewFiles ?? []), [reviewFiles]);
	// With no files the rail would only say the folder is empty, so the review
	// takes the whole width instead. A read in flight keeps the last answer, so
	// moving between two empty picks doesn't flash the rail in and out.
	const [reviewRailShown, setReviewRailShown] = useState(() => (reviewFiles?.length ?? 0) > 0);
	useLayoutEffect(() => {
		if (review.target.state !== "pending") setReviewRailShown((reviewFiles?.length ?? 0) > 0);
	}, [review.target.state, reviewFiles]);
	// A filter that matches none of the files empties the rail too; the review's
	// own no-match message then takes the whole width. Matched as the review does.
	// A rail that holds the filter stays, or nothing could clear it.
	const reviewFilter = filter.trim().toLowerCase();
	const reviewFilterMatches = !reviewFilter || (reviewFiles ?? []).some((file) => `${file.path} ${file.previousPath ?? ""}`.toLowerCase().includes(reviewFilter));
	const [reviewTreePath, setReviewTreePath] = useState<string | null>(null);
	const [reviewScrollRequest, setReviewScrollRequest] = useState<{ path: string; key: number }>();
	const selectReviewTreePath = (node: TreeNode) => {
		setReviewTreePath(node.path);
		setReviewScrollRequest((current) => ({ path: node.path, key: (current?.key ?? 0) + 1 }));
	};
	// In the preview + tree split the (already active) All-files tab doubles as
	// the tree toggle, so the header doesn't carry two file-tree buttons.
	const allFilesTabLabel = !showChanges && splitView ? (treeOpen ? t("files.hideFileTree") : t("files.showFileTree")) : t("files.allFiles");

	// Docked in the inspector's own toolbar row, the whole header shares that one
	// row, so the filter waits behind a search button until it is asked for or
	// already holds text.
	const toolbarRow = !isMaximized && Boolean(filesTopbarHost?.hasAttribute("data-files-toolbar-row"));
	const setFilterValue = (value: string) => { setFilter(value); filtersBySource.current.set(filterKey, value); };
	const filterInSummary = mode === "changes" && toolbarRow;
	const filterShown = !toolbarRow || filterOpen || filter !== "";
	const filterInRail = Boolean(mode) && isMaximized && Boolean(filesTopbarHost) && !filesActionsHost;
	const [railSummaryHost, setRailSummaryHost] = useState<HTMLDivElement | null>(null);
	// Escape unmounts the focused field; focus moves to the search button that replaces it.
	const filterButtonRef = useRef<HTMLButtonElement>(null);
	const refocusFilterButton = useRef(false);
	useLayoutEffect(() => {
		if (filterShown || !refocusFilterButton.current) return;
		refocusFilterButton.current = false;
		filterButtonRef.current?.focus();
	}, [filterShown]);
	const filterField = (
		<label className={cn("relative min-w-0", filterInSummary ? "w-40 shrink" : toolbarRow ? "w-52 shrink" : filterInRail ? "block w-full" : filesTopbarHost ? "files-popout-titlebar__filter block w-full" : "w-64 shrink")}>
			<Search className="pointer-events-none absolute left-2.5 top-1/2 size-icon-sm -translate-y-1/2 text-passive" />
			<Input
				aria-label={t("files.explorer.filter")}
				autoFocus={toolbarRow && filterOpen}
				className={cn("inspector-field-input pl-8", toolbarRow && "h-control-sm! text-xs!")}
				onBlur={toolbarRow ? () => setFilterOpen(false) : undefined}
				onChange={(event) => setFilterValue(event.target.value)}
				onKeyDown={toolbarRow ? (event) => {
					if (event.key !== "Escape") return;
					event.stopPropagation();
					refocusFilterButton.current = true;
					setFilterValue("");
					setFilterOpen(false);
				} : undefined}
				placeholder={t("files.explorer.filterPlaceholder")}
				value={filter}
			/>
		</label>
	);
	const filterButton = (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button aria-label={t("files.explorer.filter")} className="shrink-0" onClick={() => setFilterOpen(true)} ref={filterButtonRef} size="icon-sm" type="button" variant="ghost">
					<Search aria-hidden="true" className="size-icon-md" />
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{t("files.explorer.filter")}</TooltipContent>
		</Tooltip>
	);

	const viewOptions = useDiffViewOptions();
	// Everything about how the diff reads, in one menu. The preview beside the
	// tree has no review under it, so there it is only the layout and wrapping.
	const layoutToggle = showLayout ? (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					aria-label={split ? t("files.unifiedDiff") : t("files.splitDiff")}
					aria-pressed={split}
					onClick={() => setLayout(!split)}
					size="icon-sm"
					type="button"
					variant="ghost"
				>
					<DiffLayoutIcon aria-hidden="true" className="size-icon-md" split={split} />
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{split ? t("files.unifiedDiff") : t("files.splitDiff")}</TooltipContent>
		</Tooltip>
	) : null;
	// The Changes tab's row has room for the layout as a button of its own, so its menu drops the pair.
	const layoutInRow = mode === "changes";
	const viewMenu = showLayout ? (
		<>
		{layoutInRow ? layoutToggle : null}
		<DropdownMenu>
			<Tooltip>
				{/* A closing menu hands focus back here, and a tooltip that opens on
				    that focus would stay over the summary line. The button is named. */}
				<TooltipTrigger asChild onFocus={(event) => event.preventDefault()}>
					<DropdownMenuTrigger asChild>
						<Button aria-label={t("files.viewOptions")} size="icon-sm" type="button" variant="ghost">
							<SlidersHorizontal aria-hidden="true" className="size-icon-md" />
						</Button>
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent side="bottom">{t("files.viewOptions")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="end" className="min-w-56">
				{layoutInRow ? null : (
					<>
						<DropdownMenuRadioGroup onValueChange={(value) => setLayout(value === "split")} value={split ? "split" : "unified"}>
							<DropdownMenuRadioItem className="gap-2" value="unified"><Rows3 aria-hidden="true" className="size-icon-sm text-passive" />{t("files.layoutUnified")}</DropdownMenuRadioItem>
							<DropdownMenuRadioItem className="gap-2" value="split"><Columns2 aria-hidden="true" className="size-icon-sm text-passive" />{t("files.layoutSplit")}</DropdownMenuRadioItem>
						</DropdownMenuRadioGroup>
						<DropdownMenuSeparator />
					</>
				)}
				<DropdownMenuSwitchItem checked={viewOptions.wrap} onCheckedChange={(next) => setDiffViewOption("wrap", next)}>{t("files.wrapLines")}</DropdownMenuSwitchItem>
				<DropdownMenuSwitchItem checked={viewOptions.words} onCheckedChange={(next) => setDiffViewOption("words", next)}>{t("files.highlightWords")}</DropdownMenuSwitchItem>
				{showChanges ? <DropdownMenuSwitchItem checked={viewOptions.ignoreWhitespace} onCheckedChange={(next) => setDiffViewOption("ignoreWhitespace", next)}>{t("files.ignoreWhitespace")}</DropdownMenuSwitchItem> : null}
				{showChanges && session ? <DropdownMenuSwitchItem checked={viewOptions.resolvedComments} onCheckedChange={(next) => setDiffViewOption("resolvedComments", next)}>{t("files.showResolvedComments")}</DropdownMenuSwitchItem> : null}
				{showCollapse ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem className="gap-2" onSelect={() => setCollapseRequest((current) => ({ expand: reviewAllCollapsed, key: (current?.key ?? 0) + 1 }))}>
							{reviewAllCollapsed ? <ListChevronsUpDown aria-hidden="true" className="size-icon-sm text-passive" /> : <ListChevronsDownUp aria-hidden="true" className="size-icon-sm text-passive" />}
							{t(reviewAllCollapsed ? "files.expandAll" : "files.collapseAll")}
						</DropdownMenuItem>
					</>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
		</>
	) : null;

	const maximizeButton = onToggleMaximized ? (
		<Tooltip>
			{/* Closing the overlay hands focus back to this button, and a tooltip
			    that opens on that focus stays up until the pointer comes back.
			    Only keyboard focus (focus-visible) opens it; hover still does. */}
			<TooltipTrigger asChild onFocus={(event) => { if (!event.currentTarget.matches(":focus-visible")) event.preventDefault(); }}>
				{/* Sized and toned like the pinned top-bar buttons beside it. */}
				<Button
					aria-label={isMaximized ? t("common.returnToPanel") : t("common.maximize")}
					className="shrink-0"
					onClick={() => onToggleMaximized(!isMaximized)}
					size="icon-sm"
					type="button"
					variant="quiet"
				>
					{isMaximized ? (
						<Minimize2 className="size-icon-sm" aria-hidden="true" />
					) : (
						<Maximize2 className="size-icon-sm" aria-hidden="true" />
					)}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{isMaximized ? t("common.returnToPanel") : t("common.maximize")}</TooltipContent>
		</Tooltip>
	) : null;

	// `contents` wrappers name a part of the tab for dead-click telemetry
	// without adding a box to the layout.
	const reviewPane = (
		<div className="contents" data-telemetry-zone="files.review">
			<WorkspaceReviewPane
				annotation={annotation}
				target={review.target}
				onRetry={review.retryTarget}
				hostId={hostId}
				filter={filter}
				onBrowseAll={() => handleViewChange(false)}
				// Maximized, the overlay already fills the window, so the review opens
				// files in place and has no "open diff in center" action.
				canOpenInCenter={Boolean(onOpenFile) && !isMaximized}
				onOpenFile={(path, options) => {
					if (isMaximized && !(editsInCenter && options?.editing)) {
						openInMaximizedPreview(path, options);
						return;
					}
					if (isMaximized) onToggleMaximized?.(false);
					onOpenFile?.(path, options);
				}}
				onIncludeCommitsBetween={review.includeCommitsBetween}
				onShowAllCommits={review.showAllCommits}
				sessionId={sessionId}
				split={split}
				collapseRequest={collapseRequest}
				onAllCollapsedChange={setReviewAllCollapsed}
				scrollRequest={reviewScrollRequest}
				session={session}
				threadRequest={threadRequest}
				onThreadRequestHandled={onThreadRequestHandled}
				onThreadRequestMissed={onThreadRequestMissed}
				summaryHost={filterInRail ? railSummaryHost : undefined}
				summaryTrailing={filterInSummary ? (filterShown ? filterField : filterButton) : undefined}
			/>
		</div>
	);

	// Maximized, the overlay's titlebar band carries the header too: the
	// pickers at its start, the filter centred, the view controls and minimize
	// at its end, so the review needs no row of its own.
	const headerInTitlebar = isMaximized && Boolean(filesTopbarHost) && !filesActionsHost;
	const headerInFrame = showHeader && !headerInTitlebar && !toolbarRow;

	// What to review, then which branch: the changes picker truncates last,
	// the branch picker first. -ml-1.5 cancels the first trigger's own 6px
	// inline padding so its label starts on the 12px gutter.
	const pickers = showChangesTrigger || branchMenu ? (
		<div className={cn("flex min-w-0 shrink items-center gap-1", toolbarRow ? "ml-1" : "-ml-1.5")}>
			{/* In the row the picker gives way in full: its default barely shrinks, and ran under the buttons. */}
			{showChangesTrigger ? <ReviewChangesMenu {...review.changesMenu} className={toolbarRow ? "min-w-12 shrink" : undefined} /> : null}
			{branchMenu ? <ReviewBranchMenu {...branchMenu} /> : null}
		</div>
	) : null;

	// Changes or Files, as two icons named by tooltip: the row has no room for words. In the preview + tree split the (already
	// selected) Files segment doubles as the tree toggle and is named for that.
	const viewTab = "inline-flex h-5 w-6 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[active=true]:bg-secondary data-[active=true]:text-foreground";
	const viewTabs = hasViewTabs ? (
		<div aria-label={t("files.viewMode")} className="inline-flex h-6 shrink-0 items-center rounded-(--radius-control) bg-interactive-active p-0.5" role="tablist">
			<Tooltip>
				<TooltipTrigger asChild>
					<Pressable aria-label={t("files.reviewChanges")} aria-selected={showChanges} className={viewTab} data-active={showChanges} onClick={() => handleViewChange(true)} role="tab" type="button">
						<GitCompareArrows aria-hidden="true" className="size-icon-sm" />
					</Pressable>
				</TooltipTrigger>
				<TooltipContent side="bottom">{t("files.reviewChanges")}</TooltipContent>
			</Tooltip>
			<Tooltip>
				<TooltipTrigger asChild>
					<Pressable
						aria-label={allFilesTabLabel}
						aria-selected={!showChanges} className={viewTab} data-active={!showChanges} role="tab"
						onClick={() => (!showChanges && splitView ? setTreeOpen((open) => !open) : handleViewChange(false))}
						type="button"
					>
						<Folders aria-hidden="true" className="size-icon-sm" />
					</Pressable>
				</TooltipTrigger>
				<TooltipContent side="bottom">{allFilesTabLabel}</TooltipContent>
			</Tooltip>
		</div>
	) : null;

	const viewControls = (
		<>
			{viewMenu}
			{toolbarRow ? null : viewTabs}
			{showTreeToggle ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							aria-label={treeOpen ? t("files.hideFileTree") : t("files.showFileTree")}
							aria-pressed={treeOpen}
							className="shrink-0"
							onClick={() => setTreeOpen((open) => !open)}
							size="icon-sm"
							type="button"
							variant="ghost"
						>
							<FolderTree className="size-icon-md" aria-hidden="true" />
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">{treeOpen ? t("files.hideFileTree") : t("files.showFileTree")}</TooltipContent>
				</Tooltip>
			) : null}
		</>
	);

	return (
		<section className="relative flex h-full min-h-0 flex-col bg-background text-foreground" aria-label={t("files.sessionFiles")}>
			{/* The inspector top bar or the maximized overlay's titlebar hosts the
			    filter, and maximize sits at the top bar's trailing edge; the
			    overlay's titlebar also takes the pickers and view controls. Without
			    hosts they all stay in this header. */}
			{toolbarRow && filesTopbarHost ? createPortal(
				<div className="@container/files-header flex min-w-0 items-center gap-1" data-telemetry-zone="files.header">
					{showHeader ? viewTabs : null}
					{showHeader ? pickers : null}
					<span aria-hidden="true" className="min-w-0 flex-1" />
					{filterInSummary ? null : filterShown ? filterField : filterButton}
					{showHeader ? viewControls : null}
				</div>,
				filesTopbarHost,
			) : filesTopbarHost && !filterInRail ? createPortal(filterField, filesTopbarHost) : null}
			{headerInTitlebar && filesTopbarHost ? (
				<>
					{createPortal(<div className="files-popout-titlebar__start">{showHeader ? pickers : null}</div>, filesTopbarHost)}
					{createPortal(<div className={cn("files-popout-titlebar__end flex shrink-0 items-center gap-1 pr-2", filterInRail && "ml-auto")}>{showHeader ? viewControls : null}{maximizeButton}</div>, filesTopbarHost)}
				</>
			) : filesActionsHost && maximizeButton ? createPortal(maximizeButton, filesActionsHost)
				: filesTopbarHost && maximizeButton ? createPortal(<div className="ml-auto flex shrink-0 items-center pr-2">{maximizeButton}</div>, filesTopbarHost)
				: null}
			{headerInFrame ? (
				/* The header is a size container so the pickers can drop their icons
				   and stats as it narrows. Its trailing controls sit 4px from the right
				   edge with 4px gaps, like the pinned top-bar buttons above them. */
				<header className="@container/files-header flex shrink-0 items-center gap-1 pb-3 pl-3 pr-1 pt-2" data-telemetry-zone="files.header">
					{pickers}
					{filesTopbarHost ? null : <span aria-hidden="true" className="flex-1" />}
					{filesTopbarHost ? null : filterField}
					<span aria-hidden="true" className="flex-1" />
					{viewControls}
					{filesActionsHost || filesTopbarHost ? null : maximizeButton}
				</header>
			) : null}
			{/* The branch already shows in its picker; this row only appears to
			    explain an automatic fall back to the checked-out branch. */}
			{review.notice ? (
				<p className="shrink-0 border-b border-border px-3 py-1 text-caption text-muted-foreground" role="status">
					{review.notice}
				</p>
			) : null}
			{staleNotice ? (
				<div className="flex shrink-0 items-center gap-2 border-b border-border py-1 pl-3 pr-1 text-caption text-muted-foreground" role="status">
					<p className="min-w-0 flex-1">{staleNotice.message} {t("files.showingLastRead")}</p>
					{staleNotice.action}
				</div>
			) : null}
   {!showChanges && source.kind === "snapshot" && (review.target.state === "pending" || review.sourcePending) ? <PanelMessage>{t("files.loading")}</PanelMessage> : showChanges ? (
				filesQuery.isPending ? (
					<PanelMessage>{t("files.loading")}</PanelMessage>
				) : filesQuery.isError ? (
					<EmptyState
						actions={<RetryButton onClick={() => {
							clearMissingWorkspace(sessionId, hostId);
							void filesQuery.refetch();
						}} />}
						className="min-h-0 flex-1 justify-center p-6 pb-empty-offset-y"
						description={<>
							{isMissingWorkspaceError(filesQuery.error) ? t("files.error.workspaceMissing")
								: isWorkspaceNotFoundError(filesQuery.error) ? t("files.workspaceGone")
								: filesQuery.error.message}
							{pollingStopped ? <span className="block">{t("files.reviewPollingStopped")}</span> : null}
						</>}
						scene="emptyFolder"
						size="panel"
						title={t("files.error.loadWorkspace")}
					/>
				) : filesData ? (
					isMaximized ? (
						// The review keeps its panel whether or not the rail shows, so a
						// filter that empties the rail doesn't remount it (and lose its
						// collapsed and loaded files), as the tree beside the preview does.
						<ResizablePanelGroup className={cn("min-h-0 flex-1", headerInFrame && "border-t border-border")}>
							<ResizablePanel defaultSize="74%" id="files-review" minSize="40%">
								{reviewPane}
							</ResizablePanel>
							{reviewRailShown && (reviewFilterMatches || filterInRail) ? (
								<>
									<ResizableHandle />
									<ResizablePanel defaultSize="26%" id="files-review-rail" maxSize="50%" minSize="18%">
										<div className="flex h-full min-h-0 flex-col">
										{filterInRail ? <div className="shrink-0 px-3 pt-2">{filterField}</div> : null}
										{filterInRail ? <div className="shrink-0 pb-1" ref={setRailSummaryHost} /> : null}
										<div className="min-h-0 flex-1">
										{reviewFiles ? (
											<FileTree
												changedOnly
												changedOnlyData={reviewTreeData}
												expandChanged
												filterText={filter}
												onSelectPath={selectReviewTreePath}
												selectedPath={reviewTreePath}
												sessionId={sessionId}
											/>
										) : review.target.state === "pending" ? (
											<FileTreeSkeleton />
										) : null}
										</div>
										</div>
									</ResizablePanel>
								</>
							) : null}
						</ResizablePanelGroup>
					) : reviewPane
				) : null
			) : splitView ? (
				// Preview on the left, tree on the right (collapsible from the header),
				// like an editor's changed-files rail.
				<div className={cn("relative flex min-h-0 flex-1 flex-col", headerInFrame && "border-t border-border")}>
				{/* Inert while the empty state covers it, so the tree's own copy underneath is not read or reached. */}
				<ResizablePanelGroup className="min-h-0 flex-1" inert={emptyOverlay}>
					<ResizablePanel defaultSize="74%" minSize="40%">
						<ContentScrollArea>
							<FileContentPane onEdit={editsInCenter ? () => openPreviewInCenter("file", true) : undefined} onOpenInCenter={onOpenFile && selectedPath ? openPreviewInCenter : undefined} annotation={annotation} commitSha={previewRequest?.commitSha} hostId={hostId} initialEditing={previewRequest?.editing ?? false} initialMode={previewRequest?.mode} initialRequestKey={previewRequest?.key ?? 0} nothingToSelect={treeShown && treeEmpty} path={selectedPath} previousPath={selectedPreviousPath} scope={previewRequest?.scope} sessionId={sessionId} source={previewRequest?.source ?? source} split={split} toolbar="compact" />
						</ContentScrollArea>
					</ResizablePanel>
					{treeShown ? (
						<>
							<ResizableHandle />
							<ResizablePanel defaultSize="26%" minSize="18%" maxSize="50%">
								<div className="flex h-full min-h-0 flex-col">
								{filterInRail ? <div className="shrink-0 px-3 pb-1 pt-2">{filterField}</div> : null}
								<div className="min-h-0 flex-1">
								<FileTree
 source={source}
									hostId={hostId}
									changedOnly={false}
									changedOnlyData={changedOnlyData}
									filterText={filter}
									onSelectPath={handleSelectPath}
									onEmptyChange={reportTreeEmpty}
									onPrefetchPath={prefetchPath}
									selectedPath={treeSelectedPath}
									sessionId={sessionId}
									workspaceReady={workspaceReady}
								/>
								</div>
								</div>
							</ResizablePanel>
						</>
					) : null}
				</ResizablePanelGroup>
				{/* No file at all: one empty state over the whole view instead of an empty
				    preview beside an empty tree. It covers the split rather than replacing
				    it, so the tree that reports being empty stays mounted. */}
				{emptyOverlay ? (
					<EmptyState className="absolute inset-0 justify-center bg-background p-6 pb-empty-offset-y" actions={treeFailure ? <RetryButton onClick={treeFailure.retry} /> : undefined} description={treeFailure?.reason} scene="emptyFolder" size="panel" title={treeFailure ? t("files.explorer.unlisted") : t("files.explorer.empty")} />
				) : null}
				</div>
			) : (
				// The right rail remains a persistent navigator. File contents open
				// in center tabs so expanding folders and scrolling the tree survive.
				<FileTree
 source={source}
					hostId={hostId}
					changedOnly={false}
					changedOnlyData={changedOnlyData}
					filterText={filter}
					onSelectPath={handleSelectPath}
					onPrefetchPath={prefetchPath}
					selectedPath={treeSelectedPath}
					sessionId={sessionId}
					workspaceReady={workspaceReady}
				/>
			)}
		</section>
	);
}

function ContentScrollArea({ children }: { children: ReactNode }) {
	return (
		<div
			className="board-scrollbar h-full min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain bg-background"
			data-files-scroll-root=""
			data-telemetry-zone="files.preview"
		>
			<div className="flex h-full min-h-0 w-full flex-col px-0">{children}</div>
		</div>
	);
}

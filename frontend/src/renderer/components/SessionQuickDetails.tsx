import { useWorkerLabels } from "./WorkerLabelContext";
import { opensInMainView, type SessionOpenOptions } from "../lib/session-panel";
import { useQuery } from "@tanstack/react-query";
import { branchTopic, limitBoardPullRequests } from "@aoagents/product-ui";
import { useReducedMotion } from "motion/react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import {
	CalendarClock,
	CheckWaves,
	ChevronDown,
	ChevronRight,
	ChevronsUpDown,
	Clock,
	CircleCheck,
	CircleAlert,
	CircleHelp,
	CircleX,
	Cloud,
	Eye,
	FileDiff,
	Frame,
	GitBranch,
	GitMerge,
	GitPullRequest,
	GitPullRequestClosed,
	GitPullRequestDraft,
	Laptop,
	List,
	Monitor,
	MoreHorizontal,
	Package,
	Settings2,
	ShieldQuestion,
} from "@/components/app-icons";
import { useOrchestratorV2Cached } from "../hooks/useOrchestratorMode";
import type { NeedsYouItem } from "../hooks/useNeedsYou";
import { useSessionFilesReady } from "../hooks/useCloudWorkspaceReady";
import { useMoveSession, useMoveTargets } from "../hooks/useMoveSession";
import { useSessionCanvas } from "../hooks/useSessionCanvas";
import {
	isChangedWorkspaceFile,
	sessionWorkspaceFilesQueryOptions,
	type WorkspaceFilesResponse,
} from "../hooks/useSessionWorkspaceFiles";
import { artifactTitle, type ArtifactRow } from "../lib/artifacts";
import { artifactTypeLabel } from "./artifact-file-icon";
import { aoBridge } from "../lib/bridge";
import { formatTimeCompact } from "../lib/format-time";
import { prAwaitingChecks, prCanMerge, prChecksBreakdownLabel, prDisplayTitle, prHasNoChecks, prMergeQueueEntry, prMergeRoute, prQuickStatus, prRepositoryFromUrl, prReviewers, prSummaryBlockReason, samePRUrl, type PRChecksBreakdown, type PRQuickStatus, type PRReviewer } from "../lib/pr-display";
import { usePRNoChecksClock } from "../hooks/usePRNoChecksClock";
import { useCloudPRAccess } from "../hooks/useCloudPRDetails";
import { useSessionScmSummary, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import { useTitleMarquee } from "../hooks/useTitleMarquee";
import { onScreenPR } from "../lib/on-screen-prs";
import { openPR as openPRInSession } from "../lib/pr-tabs";
import { markCloudTried, useCloudTried } from "../lib/cloud-tried";
import { labelForHost } from "../lib/host-clients";
import { useShellMaybe } from "../lib/shell-context";
import { LOCAL_HOST, sessionHostId, sessionUiKey } from "../lib/hosts";
import { moveKey, useMoveStore } from "../lib/move-runner";
import { isMacPlatform } from "../lib/platform";
import { sessionBranchPresentation } from "../lib/session-branch";
import { cn } from "../lib/utils";
import { artifactDragProps, pullRequestDragProps } from "../lib/reference-drag";
import { useUiStore, type InspectorView } from "../stores/ui-store";
import {
	isOrchestratorSession,
	sessionDeliverables,
	sessionIsActive,
	sortedPRs,
	STANDALONE_WORKSPACE_ID,
	type PRState,
	type PullRequestFacts,
	type SessionArtifact,
	type WorkspaceSession,
} from "../types/workspace";
import { PRAvatar } from "./PRComments";
import { ArtifactThumbnail } from "./ArtifactThumbnail";
import { WithArtifactView } from "./WithArtifactView";
import { ArtifactSnapshotThumbnail } from "./ArtifactSnapshotThumbnail";
import { ChangeCountDescription } from "./ChangedFilesList";
import { useContinueHere } from "./cloud-suggestions/ContinueHereButton";
import { useContinueInCloud } from "./cloud-suggestions/ContinueInCloudButton";
import { ConfirmDialog } from "./ConfirmDialog";
import { blockedSentence, prMergeMethod, usePRMerge, usePRMergeAccess, usePRStateChange } from "./PRActions";
import { SubagentIcon } from "./icons";
import { isUnfinished, subagentsToList, type SubagentEntry } from "./chat/subagent-team";
import { AgentAvatar } from "./AgentAvatar";
import { MenuEntries, MenuKitContext, dropdownMenuKit, type MenuEntry } from "./menu-model";
import { SessionContextMenuItems, useCopyToClipboard } from "./SessionContextMenuItems";
import { QuickSessionControls } from "./SessionInspector";
import { QuickAccountRow } from "./SessionQuickAccount";
import { QuickRowSkeleton } from "./SessionQuickRowSkeleton";
import { INSPECTOR_SPRING_MS } from "./SessionInspectorRail";
import { BOARD_ARTIFACT_EXPANDED_LIMIT, BOARD_ARTIFACT_LIMIT } from "./SessionsBoardAdapters";
import { Button } from "./ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "./ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { Pressable } from "./ui/pressable";

/** Minimum session canvas width (px) before Quick Details reserves horizontal space instead of floating over the chat. */
export const QUICK_DETAILS_DOCK_MIN_WIDTH_PX = 940;
/** Width (px) of the floating Quick Details card. */
export const QUICK_DETAILS_WIDTH_PX = 296;
/** Internal padding (px) of the card; card border-radius = button radius (--radius-md) + this padding. */
export const QUICK_DETAILS_INNER_PADDING_PX = 6;
/** Equal inset (px) from the top and right edges of the session canvas. */
export const QUICK_DETAILS_INSET_PX = 10;
/** Total horizontal width reserved on wide windows (card + right inset + left breathing gap). */
export const QUICK_DETAILS_RESERVE_PX = QUICK_DETAILS_WIDTH_PX + QUICK_DETAILS_INSET_PX * 2;

const NO_PR_SUMMARIES: readonly SessionPRSummary[] = [];
const noDragStyle = isMacPlatform() ? ({ WebkitAppRegion: "no-drag" } as CSSProperties) : undefined;
const numberFormat = new Intl.NumberFormat();

export const prIcons: Record<PRState, { icon: typeof GitPullRequest; className: string }> = {
	open: { icon: GitPullRequest, className: "text-success" },
	draft: { icon: GitPullRequestDraft, className: "text-passive" },
	merged: { icon: GitMerge, className: "text-status-merged" },
	closed: { icon: GitPullRequestClosed, className: "text-error" },
};

/** How many of a bot's subagents its card lists before Show more. */
const BOT_SUBAGENT_LIMIT = 3;
/** How many items its card lists before Show more, besides permission requests. */
const NEEDS_YOU_LIMIT = 3;
/** How many of a bot's routines its card lists before Show more. */
const BOT_ROUTINE_LIMIT = 3;

export type SessionQuickDetailsProps = {
	connectorsRef?: (node: HTMLDivElement | null) => void;
	session: WorkspaceSession;
	hostId?: string;
	orchestrator: boolean;
	subagentsAvailable: boolean;
	previewLive?: boolean;
	onOpenArtifact?: (target: { feedback?: boolean; path: string }) => void;
	onOpenInspectorView: (view: InspectorView) => void;
	onClose?: () => void;
	onRequestArchive?: () => void;
	/** Heads the card in place of the project's name and its "..." menu: a bot's face and name on its page. */
	heading?: { icon: ReactNode; label: string };
	/** On a bot's page: what waits for the user there, listed first. The card then has no View all. */
	needsYou?: readonly NeedsYouItem[];
	/** Opens an item: a worker's session, or the orchestrator's own question in the chat. */
	onOpenNeedsYou?: (item: NeedsYouItem, options?: SessionOpenOptions) => void;
	/** The subagents its chat started. Those at work are listed. */
	botSubagents?: readonly SubagentEntry[];
	onOpenSubagent?: (id: string) => void;
	/** A bot's routines, one line each: its name, then when it runs. A row opens Summary, which says the rest. */
	botRoutines?: readonly { id: string; name: string; scheduleText: string; paused?: boolean }[];
};

/**
 * Files changed but not committed. An older daemon, or a reading that could
 * not collect all its Git state, lists them in three groups instead. A file
 * staged and then edited again is in two of them, and those two line totals
 * overlap, so such a file counts as a file with no line totals.
 */
function uncommittedWorkspaceFiles(data: WorkspaceFilesResponse) {
	const { sections } = data;
	if (sections.uncommitted && !data.degraded) return sections.uncommitted;
	const byPath = new Map<string, (typeof sections.staged)[number]>();
	for (const file of [...sections.staged, ...sections.unstaged, ...sections.untracked]) {
		byPath.set(file.path, byPath.has(file.path) ? { ...file, additions: 0, deletions: 0 } : file);
	}
	return [...byPath.values()];
}

/**
 * The Changes row's totals. The workspace compares the branch with where it
 * left its base, which still counts work that has merged since. So once every
 * PR of the session is merged or closed (`shipped`), only what is not
 * committed yet counts.
 */
function useSessionDiffStats(session: WorkspaceSession, orchestrator: boolean, shipped: boolean, hostId?: string) {
	const filesReady = useSessionFilesReady(session);
	const { data } = useQuery({
		...sessionWorkspaceFilesQueryOptions(session.id, undefined, sessionHostId(session, hostId)),
		enabled: !orchestrator && filesReady,
	});
	if (!data) {
		// The session's own list is the whole branch too, so it says nothing here.
		const fallback = shipped ? [] : (session.changedFiles ?? []);
		if (fallback.length > 0) {
			return {
				files: fallback.length,
				additions: fallback.reduce((total, f) => total + f.additions, 0),
				deletions: fallback.reduce((total, f) => total + f.deletions, 0),
				loaded: true,
			};
		}
		// Until the worktree is read, a lone unfinished PR's own diff against its base stands in for it.
		const [pr] = session.prs;
		if (!session.needsResume && session.prs.length === 1 && (pr.state === "open" || pr.state === "draft") && pr.changedFiles) {
			return { files: pr.changedFiles, additions: pr.additions ?? 0, deletions: pr.deletions ?? 0, loaded: true };
		}
		return { files: 0, additions: 0, deletions: 0, loaded: false };
	}

	// The Files count can seed this cache with a bare file list, before the groups arrive.
	if (shipped && !data.sections) return { files: 0, additions: 0, deletions: 0, loaded: false };
	const changed = shipped ? uncommittedWorkspaceFiles(data) : data.files.filter(isChangedWorkspaceFile);
	// A reading that could not collect its Git state comes back with every group
	// empty: that is unknown, not "No changes".
	if (shipped && data.degraded && changed.length === 0) return { files: 0, additions: 0, deletions: 0, loaded: false };
	return {
		files: changed.length,
		additions: changed.reduce((total, f) => total + (f.additions ?? 0), 0),
		deletions: changed.reduce((total, f) => total + (f.deletions ?? 0), 0),
		loaded: true,
	};
}

/**
 * Compact floating quick-details card for a session: project & branch header +
 * `...` menu, `Changes +X -Y`, PR rows,
 * artifact thumbnail previews, and quick Inspector links.
 */
export const SessionQuickDetailsPanel = memo(function SessionQuickDetailsPanel({
	connectorsRef,
	session,
	hostId: hostIdProp,
	orchestrator,
	subagentsAvailable,
	previewLive = true,
	onOpenArtifact,
	onOpenInspectorView,
	onRequestArchive,
	heading,
	botSubagents,
	onOpenSubagent,
	needsYou,
	onOpenNeedsYou,
	botRoutines,
}: SessionQuickDetailsProps) {
	const { t } = useTranslation();
	const workerLabels = useWorkerLabels();
	const copyToClipboard = useCopyToClipboard();
	const hostId = hostIdProp ?? session.hostId;
	// V2 has no Summary tab: the card holds what it had, and has no View all. A bot's card keeps its own.
	const botCard = needsYou !== undefined;
	const summaryGone = useOrchestratorV2Cached() && !heading && !botCard;
	const uiSessionId = sessionUiKey(session.id, hostId);
	// Capped like the board's cards; each list expands in place.
	const [prsExpanded, setPrsExpanded] = useState(false);
	const [artifactsExpanded, setArtifactsExpanded] = useState(false);
	const [subagentsExpanded, setSubagentsExpanded] = useState(false);
	const listedSubagents = useMemo(() => subagentsToList(botSubagents ?? []).filter(isUnfinished), [botSubagents]);
	const [routinesExpanded, setRoutinesExpanded] = useState(false);

	const artifactsUnseen = useUiStore((state) => Boolean(state.inspectorSessions[uiSessionId]?.artifactsUnseen));

	// The design canvas lives on this computer's daemon, so only a local session has one.
	const canvasAvailable = !session.cloud && !hostId;
	// The inspector beside this card keeps the canvas current; no second stream.
	const designFrames = useSessionCanvas(session.id, canvasAvailable, false).data?.frames.length ?? 0;
	const { branch } = sessionBranchPresentation(session);
	const showBranch = !orchestrator && Boolean(branch);
	const prs = sortedPRs(session);
	// Every PR merged or closed: what the branch holds has shipped or been dropped.
	const shipped = prs.length > 0 && prs.every((p) => p.state === "merged" || p.state === "closed");
	const diff = useSessionDiffStats(session, orchestrator, shipped, hostId);
	const limitedPrs = limitBoardPullRequests(prs);
	const visiblePrs = prsExpanded || limitedPrs.hiddenCount === 0 ? prs : limitedPrs.visible;
	// The session list's facts already name each PR and count its checks, so a row
	// is complete at once. The PR summary, the sidebar's cached query too, adds the
	// reviewers and what the row's menu needs.
	const scmSummary = useSessionScmSummary(
		session.id,
		prs.length > 0,
		session.cloud?.orgId,
		session.cloud ? session.autoInjectCI === true : false,
		hostId,
	);
	const prWrites = useCloudPRAccess(session).writes;
	const prSummary = (pr: PullRequestFacts) => {
		const summaries = scmSummary.data?.prs;
		if (!summaries || summaries.length === 0) return undefined;
		const byUrl = summaries.find((summary) => samePRUrl(summary.url, pr.url) || samePRUrl(summary.htmlUrl, pr.url));
		if (byUrl) return byUrl;
		const byNumber = summaries.filter((summary) => summary.number === pr.number);
		if (byNumber.length !== 1) return undefined;
		const candidate = byNumber[0];
		const prRepo = prRepositoryFromUrl(pr.url)?.toLowerCase();
		const candidateRepo = (candidate.repo || prRepositoryFromUrl(candidate.htmlUrl || candidate.url))?.toLowerCase();
		if (prRepo && candidateRepo && prRepo !== candidateRepo) return undefined;
		try {
			const prHost = pr.url ? new URL(pr.url).host.toLowerCase() : "";
			const candidateUrl = candidate.htmlUrl || candidate.url;
			const candidateHost = candidateUrl ? new URL(candidateUrl).host.toLowerCase() : "";
			if (prHost && candidateHost && prHost !== candidateHost) return undefined;
		} catch {
			// Non-URL inputs keep the repo check above.
		}
		return candidate;
	};
	// Re-renders when a PR with no checks reported stops counting as starting them.
	usePRNoChecksClock(scmSummary.data?.prs ?? NO_PR_SUMMARIES);


	const deliverables = sessionDeliverables(session);
	const artifacts = deliverables.length > 0 ? deliverables : (session.artifactFiles ?? []);
	const artifactCount = artifacts.length;
	const artifactPreviews = artifacts.slice(0, artifactsExpanded ? BOARD_ARTIFACT_EXPANDED_LIMIT : BOARD_ARTIFACT_LIMIT);
	const showReviews = !orchestrator && (Boolean(session.cloud) || prs.some((p) => p.state === "open" || p.state === "draft"));
	const showChanges = !orchestrator && (!session.needsResume || diff.files > 0);
	const title =
		session.workspaceId === STANDALONE_WORKSPACE_ID
			? session.title || session.workspaceName
			: session.workspaceName || session.title;

	const jumpTo = (view: InspectorView) => {
		onOpenInspectorView(view);
	};

	// Artifacts with thumbnail previews. A bot's card shows them last.
	const artifactsSection = artifactCount > 0 ? (
		<>
			<div className="mx-2 my-1.5 border-t border-border" data-quick-details-divider="" />
			<div className="flex flex-col gap-1.5" data-testid="quick-details-artifacts-section">
				<QuickRow
					badge={artifactsUnseen}
					count={artifactCount}
					icon={<Package aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />}
					label={t("artifacts.title")}
					onClick={() => jumpTo("artifacts")}
					testId="quick-details-link-artifacts"
				/>
				<div className="grid grid-cols-2 gap-2 px-2 pb-1.5">
					{artifactPreviews.map((artifact) => (
						<QuickArtifactPreviewTile
							artifact={artifact}
							hostId={hostId}
							key={artifact.path}
							onOpen={() => {
								if (onOpenArtifact) onOpenArtifact({ path: artifact.path });
								else jumpTo("artifacts");
							}}
							previewLive={previewLive}
							session={session}
						/>
					))}
				</div>
				{artifactCount > BOARD_ARTIFACT_LIMIT ? (
					<div className={cn("flex flex-wrap items-center gap-x-3", !botCard && "-mt-1 pb-1")}>
						{botCard ? (
							// On a bot's page, the same Show more row its sessions and routines have.
							<Pressable
								aria-expanded={artifactsExpanded}
								className="group flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
								data-testid="quick-details-artifact-overflow-toggle"
								onClick={() => setArtifactsExpanded((current) => !current)}
								type="button"
							>
								<ChevronDown aria-hidden="true" className={cn("size-icon-sm shrink-0 transition-transform", artifactsExpanded && "rotate-180")} />
								<span className="truncate">{artifactsExpanded ? t("shell.showLess") : t("shell.showMore")}</span>
							</Pressable>
						) : (
							<QuickOverflowToggle
								expanded={artifactsExpanded}
								moreLabel={t("shell.moreArtifacts", { count: artifactCount - BOARD_ARTIFACT_LIMIT })}
								onToggle={() => setArtifactsExpanded((current) => !current)}
								testId="quick-details-artifact-overflow-toggle"
							/>
						)}
						{artifactsExpanded && artifactCount > BOARD_ARTIFACT_EXPANDED_LIMIT ? (
							<Pressable
								className="text-center rounded-sm px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
								onClick={() => jumpTo("artifacts")}
								type="button"
							>
								{t("shell.openArtifactsInInspector")}
							</Pressable>
						) : null}
					</div>
				) : null}
			</div>
		</>
	) : null;

	// A session's PR, local or Cloud, opens in its PR view.
	// ⌘-click (Ctrl-click off macOS) opens it on its provider instead, as a link would.
	const openPR = (url: string, event?: { metaKey: boolean; ctrlKey: boolean }, browserUrl = url) => {
		if (!url) return;
		const inBrowser = Boolean(event && (isMacPlatform() ? event.metaKey : event.ctrlKey));
		if (!inBrowser) {
			openPRInSession(uiSessionId, url);
			return;
		}
		void aoBridge.app.openExternal(browserUrl).catch(() => undefined);
	};

	// A PR row's right-click menu, words only, built from what the row already
	// read so it opens on its final rows. Open goes where a click does.
	const prLinkEntries = (url: string, summary: SessionPRSummary | undefined): MenuEntry[] => {
		const browserUrl = summary?.htmlUrl || url;
		const entries: MenuEntry[] = [];
		entries.push({ kind: "item", id: "pr-open", label: t("command.open"), onSelect: () => openPR(url), accelerator: "o" });
		entries.push({
			kind: "item",
			id: "pr-open-provider",
			label: summary?.provider === "gitlab" ? t("inspector.review.openOnGitLab") : t("pr.merge.openOnGitHub"),
			onSelect: () => void aoBridge.app.openExternal(browserUrl).catch(() => undefined),
			accelerator: "g",
		});
		return entries;
	};
	const prCopyEntries = (url: string, summary: SessionPRSummary | undefined): MenuEntry[] => {
		const browserUrl = summary?.htmlUrl || url;
		const branchName = summary?.sourceBranch?.trim();
		const entries: MenuEntry[] = [{ kind: "item", id: "pr-copy-link", label: t("pr.comments.copyLink"), onSelect: () => copyToClipboard(browserUrl), accelerator: "c" }];
		if (branchName) entries.push({ kind: "item", id: "pr-copy-branch", label: t("command.copyBranch"), onSelect: () => copyToClipboard(branchName), accelerator: "b" });
		return entries;
	};

	return (
		<div
			className="flex min-w-0 flex-col select-none"
			data-testid="session-quick-details-content"
			style={{ padding: QUICK_DETAILS_INNER_PADDING_PX }}
		>
			{/* Header: project name + branch + "..." actions */}
			<div className={cn("flex items-start justify-between gap-2", heading ? null : "px-2 py-1.5")}>
				<div className="min-w-0 flex-1">
					{heading ? (
						// A bot's card: its face and name are a row like the others, and open Summary.
						<Pressable
							className="group flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium text-muted-foreground hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
							data-quick-details-row=""
							data-testid="quick-details-heading"
							onClick={() => jumpTo("summary")}
							title={heading.label}
							type="button"
						>
							<span className="flex shrink-0 items-center">{heading.icon}</span>
							<span className="truncate">{heading.label}</span>
						</Pressable>
					) : (
						<div className="flex min-w-0 items-center gap-2 text-sm font-medium text-muted-foreground" title={title}>
							<span className="truncate">{title}</span>
						</div>
					)}
					{showBranch && branch ? (
						<Pressable
							aria-label={t("command.copyBranch")}
							className="text-center mt-1 inline-flex max-w-full min-w-0 items-center gap-2 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
							onClick={() => copyToClipboard(branch)}
							title={branch}
							type="button"
						>
							<span className="inline-flex size-icon-sm shrink-0 items-center justify-center">
								<GitBranch aria-hidden="true" className="size-icon-xs shrink-0" />
							</span>
							<span className="min-w-0 truncate">{branchTopic(branch)}</span>
						</Pressable>
					) : null}
				</div>
				{heading ? null : (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								aria-label={t(workerLabels ? "worker.actions" : "quickDetails.actions")}
								className="shrink-0 text-muted-foreground transition-none before:inset-0 before:transition-none! hover:text-foreground"
								data-testid="quick-details-actions-trigger"
								size="icon-xs"
								type="button"
								variant="quiet"
							>
								<MoreHorizontal aria-hidden="true" className="size-icon-sm" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-48">
							<MenuKitContext.Provider value={dropdownMenuKit}>
								<SessionContextMenuItems
									onArchive={onRequestArchive}
									session={session}
								/>
							</MenuKitContext.Provider>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</div>

			{needsYou?.length ? (
				<div className="pb-1.5">
					<NeedsYouSection items={needsYou} onOpen={onOpenNeedsYou} onOpenPR={openPR} />
				</div>
			) : null}

			{/* Primary row: Changes +X -Y */}
			{showChanges ? (
				<Pressable
					className="group flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
					data-quick-details-row=""
					data-testid="quick-details-changes-row"
					onClick={() => jumpTo("files")}
					type="button"
				>
					<span className="flex min-w-0 items-center gap-2 text-foreground group-hover:text-foreground">
						<FileDiff aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />
						<span className="truncate font-medium">{t("quickDetails.changes")}</span>
						{diff.files > 0 && (diff.additions > 0 || diff.deletions > 0) ? (
							<span className="shrink-0 text-xs text-muted-foreground group-hover:text-foreground">
								{t("quickDetails.filesChanged", { count: diff.files })}
							</span>
						) : null}
					</span>
					{diff.additions > 0 || diff.deletions > 0 ? (
						<span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums" data-testid="quick-details-diff-stats">
							{diff.additions > 0 ? <span aria-hidden="true" className="text-success">+{numberFormat.format(diff.additions)}</span> : null}
							{diff.deletions > 0 ? <span aria-hidden="true" className="text-error">-{numberFormat.format(diff.deletions)}</span> : null}
							<ChangeCountDescription additions={diff.additions} deletions={diff.deletions} />
						</span>
					) : (
						<span className="shrink-0 text-xs text-muted-foreground group-hover:text-foreground">
							{diff.files > 0
								? t("quickDetails.filesChanged", { count: diff.files })
								: diff.loaded
									? t("quickDetails.noChanges")
									: "—"}
						</span>
					)}
				</Pressable>
			) : null}

			{/* Design: the frames on the session's canvas */}
			{canvasAvailable && designFrames > 0 ? (
				<Pressable
					className="group flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
					data-quick-details-row=""
					data-testid="quick-details-design-row"
					onClick={() => jumpTo("canvas")}
					type="button"
				>
					<span className="flex min-w-0 items-center gap-2 text-foreground group-hover:text-foreground">
						<Frame aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />
						<span className="truncate font-medium">{t("quickDetails.design")}</span>
					</span>
					<span className="shrink-0 text-xs text-muted-foreground group-hover:text-foreground">
						{t("quickDetails.frames", { count: designFrames })}
					</span>
				</Pressable>
			) : null}

			{/* The chat fills the inner div once it has its connectors; until then the skeleton stands in for the row
			    (styles.css hides it once the row is there). A bot's card holds no room: its chat may never fill the row. */}
			{connectorsRef ? (
				<div data-quick-details-connectors-slot="">
					<div ref={connectorsRef} />
					{heading ? null : <QuickRowSkeleton />}
				</div>
			) : null}

			{/* Where it runs, and the moves to the other places */}
			{!orchestrator ? <QuickMoveMenu session={!hostId || hostId === LOCAL_HOST || session.hostId === hostId ? session : { ...session, hostId }} /> : null}

			{summaryGone || botCard ? <QuickAccountRow hostId={hostId} session={session} /> : null}

			{/* Pull Requests */}
			{prs.length > 0 ? (
				<>
					<div className="mx-2 my-1.5 border-t border-border" data-quick-details-divider="" />
					<div className="flex flex-col gap-0.5" data-testid="quick-details-prs-section">
						{visiblePrs.map((pr) => {
							const summary = prSummary(pr);
							const effectiveState = summary?.state === "merged" ? "merged" : pr.state;
							const PrIcon = prIcons[effectiveState].icon;
							const effectiveFacts = summary
								? {
									state: effectiveState,
									ci: pr.ci && pr.ci !== "unknown" ? pr.ci : (summary.ci?.state ?? pr.ci),
									mergeability: pr.mergeability && pr.mergeability !== "unknown" ? pr.mergeability : (summary.mergeability?.state ?? pr.mergeability),
									review: pr.review && pr.review !== "none" ? pr.review : (summary.review?.decision ?? pr.review),
								}
								: pr;
							const status = prQuickStatus(effectiveFacts, summary?.ci.checks ?? pr.checks, summary?.ci.state, summary !== undefined && prAwaitingChecks(summary));
							const number = t("pr.others.short", { number: pr.number });
							const fullTitle = (summary?.title || pr.title)?.trim();
							const title = fullTitle ? prDisplayTitle(fullTitle) : undefined;
							// Everyone who has reviewed or commented, from their submitted reviews: a
							// request still unanswered isn't shown, and a re-request doesn't hide
							// someone who already answered.
							const submitted = new Set((summary?.review?.reviews ?? []).map((review) => review.reviewerId));
							const reviewers = submitted.size > 0 ? prReviewers(summary!).filter((reviewer) => submitted.has(reviewer.login)) : [];
							const checksMeta = status.checks
								? <QuickChecksMeta checks={status.checks} label={status.label} />
								: status.starting
									// The empty ring the count's ring fills from, so the row does not jump when the first check arrives.
									? <span className="inline-flex items-center gap-1" data-checks-state="starting"><span aria-hidden="true" className="inline-flex size-3 shrink-0"><QuickChecksRing fraction={0} /></span>{status.label}</span>
									: status.label;
							const row: QuickRowProps = {
								icon: <PrIcon aria-hidden="true" className={cn("size-icon-sm shrink-0", prIcons[effectiveState].className)} />,
								label: title || number,
								labelDetail: title ? number : undefined,
								meta: checksMeta,
								metaClassName: status.className,
								metaEnd: reviewers.length > 0 ? <QuickReviewers reviewers={reviewers} /> : undefined,
								stacked: true,
								title: fullTitle ? `${fullTitle} ${number}` : undefined,
								onClick: (event) => openPR(pr.url, event, summary?.htmlUrl || pr.url),
								testId: "quick-details-pr-row",
								rowRef: onScreenPR(pr.url, hostId),
								drag: pr.url ? pullRequestDragProps(pr.url) : undefined,
							};
							const links = prLinkEntries(pr.url, summary);
							const copies = prCopyEntries(pr.url, summary);
							return summary && prWrites
								? <QuickPRRow cloud={session.cloud} copies={copies} facts={pr} hostId={hostId} key={pr.url || pr.number} links={links} pr={summary} row={row} sessionId={session.id} />
								: <QuickRow {...row} key={pr.url || pr.number} menuEntries={[...links, { kind: "separator", id: "pr-copy-sep" }, ...copies]} />;
						})}
						{limitedPrs.hiddenCount > 0 ? (
							<QuickOverflowToggle
								expanded={prsExpanded}
								moreLabel={t("pr.checks.more", { count: limitedPrs.hiddenCount })}
								onToggle={() => setPrsExpanded((current) => !current)}
								testId="quick-details-pr-overflow-toggle"
							/>
						) : null}
					</div>
				</>
			) : null}

			{botCard ? null : artifactsSection}

			{/* Quick Inspector links */}
			{(botCard || summaryGone) && listedSubagents.length === 0 && !subagentsAvailable && !showReviews ? null : <div className="mx-2 my-1.5 border-t border-border" data-quick-details-divider="" />}
			<div className="flex flex-col gap-0.5">
				{listedSubagents.length > 0 ? (
					<>
						<QuickRow
							arrow
							icon={<SubagentIcon aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />}
							label={t("inspector.subagents")}
							muted
							onClick={() => jumpTo("summary")}
							testId="quick-details-link-bot-subagents"
						/>
						{(subagentsExpanded ? listedSubagents : listedSubagents.slice(0, BOT_SUBAGENT_LIMIT)).map((agent) => (
							<QuickRow
								icon={<AgentAvatar className="size-icon-sm shrink-0" decorative provider={agent.harness ?? "claude-code"} />}
								key={agent.id}
								label={agent.title}
								onClick={() => onOpenSubagent?.(agent.id)}
								testId="quick-details-bot-subagent"
							/>
						))}
						{listedSubagents.length > BOT_SUBAGENT_LIMIT ? (
							<QuickShowMore expanded={subagentsExpanded} onToggle={() => setSubagentsExpanded((current) => !current)} testId="quick-details-subagent-overflow-toggle" />
						) : null}
						{showReviews ? <div className="mx-2 my-1 border-t border-border" /> : null}
					</>
				) : null}
				{showReviews ? (
					<QuickRow
						icon={<CheckWaves aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />}
						label={t("inspector.reviewTab")}
						onClick={() => jumpTo("reviews")}
						testId="quick-details-link-reviews"
					/>
				) : null}
				{subagentsAvailable ? (
					<QuickRow
						icon={<SubagentIcon aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />}
						arrow={botCard}
						label={t("inspector.subagents")}
						onClick={() => jumpTo("subagents")}
						testId="quick-details-link-subagents"
					/>
				) : null}
				{/* A bot's card opens Summary from its Subagents and Routines rows. */}
				{botCard || summaryGone ? null : <QuickRow
					icon={<List aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />}
					label={t("quickDetails.viewAll")}
					muted
					onClick={() => jumpTo("summary")}
					testId="quick-details-link-summary"
				/>}
			</div>
			{summaryGone ? <QuickSessionControls frame={QuickControlsDisclosure} hostId={hostId} session={session} /> : null}
			{botRoutines?.length ? (
				<>
					<div className="mx-2 my-1.5 border-t border-border" />
					<div className="flex flex-col gap-0.5" data-testid="quick-details-routines">
						<QuickRow
							arrow
							icon={<CalendarClock aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />}
							label={t("projectBots.routines.title")}
							muted
							onClick={() => jumpTo("summary")}
							testId="quick-details-link-routines"
						/>
						{(routinesExpanded ? botRoutines : botRoutines.slice(0, BOT_ROUTINE_LIMIT)).map((routine) => (
							<QuickRow
								icon={<Clock aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />}
								key={routine.id}
								label={routine.name}
								meta={routine.paused ? t("projectBots.routines.paused") : routine.scheduleText}
								muted={routine.paused}
								onClick={() => jumpTo("summary")}
								testId="quick-details-bot-routine"
								title={`${routine.name} · ${routine.scheduleText}`}
								truncateMeta
							/>
						))}
						{botRoutines.length > BOT_ROUTINE_LIMIT ? (
							<Pressable
								aria-expanded={routinesExpanded}
								className="group flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
								data-testid="quick-details-routine-overflow-toggle"
								onClick={() => setRoutinesExpanded((current) => !current)}
								type="button"
							>
								<ChevronDown aria-hidden="true" className={cn("size-icon-sm shrink-0 transition-transform", routinesExpanded && "rotate-180")} />
								<span className="truncate">{routinesExpanded ? t("shell.showLess") : t("shell.showMore")}</span>
							</Pressable>
						) : null}
					</div>
				</>
			) : null}
			{botCard ? artifactsSection : null}
		</div>
	);
});

/**
 * Where the session runs, as a menu of the places it can move to: This computer,
 * Cloud, then each connected computer with a project for its repository, the
 * current place checked. A Cloud move opens the move dialog, which says what moves
 * and, signed out of Orchestrator Cloud, offers the sign-in there: the menu itself
 * never opens the browser. A computer move is the session menu's Move to, its
 * progress and failures in the session's banner. Shown only while a move is
 * offered. On a project where nobody has tried Cloud yet on this device, a
 * session offered Cloud wears a blue notification dot on its icon's corner until
 * the menu or a move is opened.
 */
function QuickMoveMenu({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const toCloud = useContinueInCloud(session);
	const toHere = useContinueHere(session);
	const openMoveSession = useUiStore((state) => state.openMoveSession);
	const cloudTried = useCloudTried(session.workspaceId);
	const computerMovable = !session.cloud && !session.movedTo && !session.moveStarted && sessionIsActive(session) && !isOrchestratorSession(session) && session.workspaceId !== STANDALONE_WORKSPACE_ID;
	const { targets } = useMoveTargets(computerMovable ? session : undefined, { cachedOnly: true });
	const move = useMoveSession(computerMovable ? session : undefined);
	const moving = useMoveStore((state) => {
		const phase = state.moves[moveKey(session.hostId, session.id)]?.phase;
		return phase === "waiting" || phase === "moving";
	});
	const computers = move ? targets.filter((target, index) => targets.findIndex((other) => other.hostId === target.hostId) === index) : [];
	const placeOf = (hostId: string) => (hostId === LOCAL_HOST ? "local" : `host:${hostId}`);
	const place = session.cloud ? "cloud" : placeOf(session.hostId ?? LOCAL_HOST);
	const cloudShown = Boolean(session.cloud) || toCloud.available;
	const localShown = place === "local" || (session.cloud ? toHere.available : computers.some((target) => target.hostId === LOCAL_HOST));
	const remoteHosts = useShellMaybe()?.remoteHosts;
	const labelOf = (hostId: string) => remoteHosts?.find((host) => host.hostId === hostId)?.label || labelForHost(hostId) || hostId;
	const hostLabel = session.hostId ? labelOf(session.hostId) : "";
	const machines = [
		...(session.hostId && !session.cloud ? [{ hostId: session.hostId }] : []),
		...computers.filter((target) => target.hostId !== LOCAL_HOST),
	];
	const offered = (cloudShown && place !== "cloud") || (localShown && place !== "local") || machines.some((machine) => placeOf(machine.hostId) !== place);
	if (!offered) return null;
	const Icon = session.cloud ? Cloud : session.hostId ? Monitor : Laptop;
	const invite = cloudShown && !session.cloud && !cloudTried;
	return (
		<DropdownMenu
			onOpenChange={(open) => {
				if (open && cloudShown) markCloudTried(session.workspaceId);
			}}
		>
			<DropdownMenuTrigger asChild>
				<Pressable
					className="group flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
					data-quick-details-row=""
					data-testid="quick-details-move-row"
					type="button"
				>
					<span className="flex min-w-0 items-center gap-2 text-foreground group-hover:text-foreground">
						<span className="relative inline-flex shrink-0">
							<Icon aria-hidden="true" className="size-icon-sm text-muted-foreground group-hover:text-foreground" />
							{invite ? (
								<span
									aria-hidden="true"
									className="pointer-events-none absolute -right-1 -top-1 size-2 rounded-full bg-status-working ring-2 ring-(--quick-details-fill)"
									data-cloud-invite-badge=""
								/>
							) : null}
						</span>
						<span className="truncate font-medium">{session.cloud ? t("shell.cloudProjectBadge") : session.hostId ? hostLabel : t("shell.orchestratorPreview.thisComputer")}</span>
					</span>
					<ChevronsUpDown aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground group-hover:text-foreground" />
				</Pressable>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="min-w-48">
				<DropdownMenuRadioGroup
					value={place}
					onValueChange={(value) => {
						if (value === place) return;
						if (value === "cloud" || session.cloud) {
							openMoveSession(session);
							return;
						}
						const target = computers.find((each) => placeOf(each.hostId) === value);
						if (target) move?.choose(target);
					}}
				>
					{localShown ? (
						<DropdownMenuRadioItem data-testid="quick-details-move-local" disabled={moving && place !== "local"} value="local">
							<Laptop aria-hidden="true" />
							{t("shell.orchestratorPreview.thisComputer")}
						</DropdownMenuRadioItem>
					) : null}
					{cloudShown ? (
						<DropdownMenuRadioItem data-testid="quick-details-move-cloud" disabled={moving && place !== "cloud"} value="cloud">
							<Cloud aria-hidden="true" />
							{t("shell.cloudProjectBadge")}
						</DropdownMenuRadioItem>
					) : null}
					{machines.map((machine) => (
						<DropdownMenuRadioItem
							data-testid={`quick-details-move-host-${machine.hostId}`}
							disabled={moving && placeOf(machine.hostId) !== place}
							key={machine.hostId}
							value={placeOf(machine.hostId)}
						>
							<Monitor aria-hidden="true" />
							<span className="truncate">{labelOf(machine.hostId)}</span>
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function QuickArtifactPreviewTile({
	artifact,
	hostId,
	session,
	previewLive,
	onOpen,
}: {
	artifact: SessionArtifact;
	hostId?: string;
	session: WorkspaceSession;
	previewLive: boolean;
	onOpen: () => void;
}) {
	const row: ArtifactRow = {
		...artifact,
		sessionId: session.id,
		sessionTitle: session.title ?? "",
		cloud: session.cloud,
		hostId,
	};
	const { t } = useTranslation();
	return (
		<Pressable
			className="group flex min-w-0 flex-col gap-1.5 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
			data-testid="quick-details-artifact-preview"
			onClick={onOpen}
			title={artifact.path}
			type="button"
			{...artifactDragProps(row)}
		>
			<span className="relative block aspect-[16/10] w-full overflow-hidden rounded-md bg-background ring-1 ring-border group-hover:ring-foreground/25" data-quick-details-preview="">
				{/* A local page shows its cached snapshot, like the gallery's cards: a live
				    preview here kept the page running, about 10% CPU and a frame drawn
				    every vsync for a card 129 px wide. */}
				{row.kind === "html" && !row.cloud && (!row.hostId || row.hostId === LOCAL_HOST)
					? <ArtifactSnapshotThumbnail key={`${row.rawUrl}:${row.inlineUrl}:${row.updatedAt}`} previewLive={previewLive} row={row} size="16:10" />
					: <WithArtifactView key={`${row.rawUrl}:${row.inlineUrl}:${row.updatedAt}`} row={row}>{(view) => <ArtifactThumbnail previewLive={previewLive} row={row} view={view} />}</WithArtifactView>}
			</span>
			<span className="flex min-w-0 gap-1 text-caption text-muted-foreground group-hover:text-foreground">
				<span className="truncate">{artifactTitle(artifact.name)}</span>
				<span className="shrink-0 text-passive">{artifactTypeLabel(t, artifact)}</span>
			</span>
		</Pressable>
	);
}

/** The session's controls at the foot of the card, closed until asked for; opens at once. */
function QuickControlsDisclosure({ title, children }: { title: string; children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const Chevron = open ? ChevronDown : ChevronRight;
	return (
		<>
			<div className="mx-2 my-1.5 border-t border-border" data-quick-details-divider="" />
			<Pressable
				aria-expanded={open}
				className="group flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
				data-quick-details-row=""
				data-testid="quick-details-session-controls-toggle"
				onClick={() => setOpen((current) => !current)}
				type="button"
			>
				<Chevron aria-hidden="true" className="size-icon-sm shrink-0" />
				<span className="truncate">{title}</span>
			</Pressable>
			{open ? <div className="px-2 pb-1" data-testid="quick-details-session-controls">{children}</div> : null}
		</>
	);
}

/** "+N more" / "Show less" under a capped list, as on the board's cards. */
function QuickOverflowToggle({
	expanded,
	moreLabel,
	onToggle,
	testId,
}: {
	expanded: boolean;
	moreLabel: string;
	onToggle: () => void;
	testId: string;
}) {
	const { t } = useTranslation();
	return (
		<Pressable
			aria-expanded={expanded}
			className="text-center self-start rounded-sm px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
			data-testid={testId}
			onClick={onToggle}
			type="button"
		>
			{expanded ? t("shell.showLess") : moreLabel}
		</Pressable>
	);
}

/**
 * Where each reviewer stands, in GitHub's colours: approved green, changes
 * requested red, asked to look again (after new commits) amber. A comment
 * alone gets no mark.
 */
const reviewerBadge: Record<PRReviewer["status"], { color?: string; label: "pr.review.approved" | "pr.review.changesRequested" | "pr.review.pending" | "pr.tab.reviewerCommented" }> = {
	approved: { color: "bg-(--color-github-success)", label: "pr.review.approved" },
	changes_requested: { color: "bg-(--color-github-danger)", label: "pr.review.changesRequested" },
	pending: { color: "bg-(--color-github-attention)", label: "pr.review.pending" },
	commented: { label: "pr.tab.reviewerCommented" },
};

/** A reviewer's verdict as a small dot on their avatar's lower left, edged in the card's colour so it parts from the photo. */
function ReviewerBadge({ status }: { status: PRReviewer["status"] }) {
	const { color } = reviewerBadge[status];
	if (!color) return null;
	return <span aria-hidden="true" className={cn("absolute bottom-0 left-0 size-1.5 rounded-full ring-1 ring-(--quick-details-fill)", color)} data-review-badge={status} />;
}

/**
 * Reviewers' avatars, at most three then "+N", each in a thin ring of the
 * card's colour. A reviewer with a verdict wears it as a badge on the avatar's
 * lower left, and the hover says who said what.
 */
function QuickReviewers({ reviewers }: { reviewers: readonly Pick<PRReviewer, "login" | "bot" | "status">[] }) {
	const { t } = useTranslation();
	const shown = reviewers.slice(0, QUICK_REVIEWERS_SHOWN);
	const more = reviewers.length - shown.length;
	const names = t("quickDetails.reviewedBy", { names: reviewers.map((reviewer) => reviewer.login).join(", ") });
	const verdicts = reviewers.map((reviewer) => `${reviewer.login}: ${t(reviewerBadge[reviewer.status].label)}`);
	return (
		<span
			aria-label={`${names}. ${verdicts.join(", ")}`}
			className="inline-flex items-center gap-1"
			data-testid="quick-details-pr-reviewers"
			role="img"
			title={[names, ...verdicts].join("\n")}
		>
			{shown.map((reviewer) => (
				<span className="relative inline-flex shrink-0 rounded-full ring-1 ring-(--quick-details-fill)" data-review-status={reviewer.status} key={reviewer.login}>
					<PRAvatar bot={reviewer.bot} name={reviewer.login} size="sm" />
					<ReviewerBadge status={reviewer.status} />
				</span>
			))}
			{more > 0 ? <span aria-hidden="true" className="ml-0.5 tabular-nums text-muted-foreground">{t("share.people.more", { count: more })}</span> : null}
		</span>
	);
}

const QUICK_REVIEWERS_SHOWN = 3;

/**
 * A PR's checks in little width: a glyph and "12/32", the full wording ("12/32
 * checks passed") read out and shown on hover. A running run's ring fills as
 * its checks pass. Hovering or focusing the row turns the glyph into a ring cut
 * by where every check stands, in GitHub's colours, and the hover spells it out.
 * A failing run reads "2 failing · 5 running" instead and holds still on hover.
 */
function QuickChecksMeta({ checks, label }: { checks: NonNullable<PRQuickStatus["checks"]>; label: string }) {
	const { t } = useTranslation();
	const { state, count, total, breakdown } = checks;
	const detail = prChecksBreakdownLabel(breakdown);
	if (state === "failed") {
		// A failing run says so in words, as GitHub does: "1 failing · 5 running",
		// its ring filling as checks finish, then a cross. The words already say
		// what the hover would, so it holds still.
		const finished = total - breakdown.running;
		return (
			<span className="inline-flex items-center gap-1" data-checks-state={state} title={detail ? `${label}\n${detail}` : label}>
				<span aria-hidden="true" className="inline-flex size-3 shrink-0">
					{breakdown.running > 0 ? <QuickChecksRing fraction={total > 0 ? finished / total : 0} /> : <CircleX aria-hidden="true" className="size-icon-xs" />}
				</span>
				<span aria-hidden="true" className="whitespace-nowrap tabular-nums">{t("pr.checks.count.failed", { count })}</span>
				{breakdown.running > 0 ? (
					<span aria-hidden="true" className="whitespace-nowrap tabular-nums text-muted-foreground" data-checks-running="">
						· {t("pr.checks.count.running", { count: breakdown.running })}
					</span>
				) : null}
				<span className="sr-only">{detail ? `${label}, ${detail}` : label}</span>
			</span>
		);
	}
	const glyph = state === "passed" ? <CircleCheck aria-hidden="true" className="size-icon-xs" /> : <QuickChecksRing fraction={total > 0 ? count / total : 0} />;
	const fade = "transition-opacity duration-normal ease-out motion-reduce:transition-none";
	return (
		<span className="inline-flex items-center gap-1" data-checks-state={state} title={detail ? `${label}\n${detail}` : label}>
			<span aria-hidden="true" className="relative inline-flex size-3 shrink-0">
				<span className={cn("absolute inset-0 inline-flex group-hover:opacity-0 group-focus-visible:opacity-0", fade)}>{glyph}</span>
				<span className={cn("absolute inset-0 inline-flex opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100", fade)}>
					<QuickChecksBreakdownRing breakdown={breakdown} />
				</span>
			</span>
			{/* While checks run, the hover trades the count for how many are still running, shimmering like the chat's working line. */}
			<span aria-hidden="true" className={cn("tabular-nums", breakdown.running > 0 && "group-hover:hidden group-focus-visible:hidden")}>{count}/{total}</span>
			{breakdown.running > 0 ? (
				<span aria-hidden="true" className="chat-working-shimmer hidden whitespace-nowrap tabular-nums group-hover:inline group-focus-visible:inline" data-checks-running="">
					{t("pr.checks.count.running", { count: breakdown.running })}
				</span>
			) : null}
			<span className="sr-only">{detail ? `${label}, ${detail}` : label}</span>
		</span>
	);
}

const RING_RADIUS = 4.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** The gap between two states' arcs, along the ring. */
const RING_GAP = 1.4;
/** The shortest arc drawn, so one check among many still shows. */
const RING_MIN_ARC = 0.9;

/** Clockwise from the top, the order GitHub's merge box lists them: passed, failed, running, skipped. */
const RING_SEGMENTS = [
	{ state: "passed", color: "var(--color-github-success)" },
	{ state: "failed", color: "var(--color-github-danger)" },
	{ state: "running", color: "var(--color-github-attention)" },
	{ state: "skipped", color: "var(--color-github-muted)" },
] as const satisfies readonly { state: keyof PRChecksBreakdown; color: string }[];

/** Each state's arc on the ring, as a start and a length, with a gap between neighbours. */
export function quickChecksRingArcs(breakdown: PRChecksBreakdown): { state: keyof PRChecksBreakdown; color: string; start: number; length: number }[] {
	const shown = RING_SEGMENTS.filter((segment) => breakdown[segment.state] > 0);
	const total = shown.reduce((sum, segment) => sum + breakdown[segment.state], 0);
	if (total === 0) return [];
	const gap = shown.length > 1 ? RING_GAP : 0;
	const room = RING_CIRCUMFERENCE - gap * shown.length;
	// Every arc gets the minimum first and the rest is shared by count, so the arcs
	// always fit the ring however lopsided the split.
	const spare = room - RING_MIN_ARC * shown.length;
	let start = 0;
	return shown.map((segment) => {
		const length = RING_MIN_ARC + (spare * breakdown[segment.state]) / total;
		const arc = { ...segment, start, length };
		start += length + gap;
		return arc;
	});
}

function QuickChecksBreakdownRing({ breakdown }: { breakdown: PRChecksBreakdown }) {
	return (
		<svg aria-hidden="true" className="size-3 -rotate-90" data-checks-breakdown="" viewBox="0 0 12 12">
			{quickChecksRingArcs(breakdown).map((arc) => (
				<circle
					cx="6"
					cy="6"
					data-checks-arc={arc.state}
					fill="none"
					key={arc.state}
					r={RING_RADIUS}
					stroke={arc.color}
					strokeDasharray={`${arc.length} ${RING_CIRCUMFERENCE}`}
					strokeDashoffset={-arc.start}
					strokeWidth="1.5"
				/>
			))}
		</svg>
	);
}

function QuickChecksRing({ fraction }: { fraction: number }) {
	const circumference = RING_CIRCUMFERENCE;
	return (
		<svg aria-hidden="true" className="size-3 -rotate-90" viewBox="0 0 12 12">
			<circle cx="6" cy="6" fill="none" r={RING_RADIUS} stroke="currentColor" strokeOpacity={0.3} strokeWidth="1.5" />
			<circle
				cx="6"
				cy="6"
				fill="none"
				r={RING_RADIUS}
				stroke="currentColor"
				strokeDasharray={`${circumference * Math.min(Math.max(fraction, 0), 1)} ${circumference}`}
				strokeLinecap="round"
				strokeWidth="1.5"
			/>
		</svg>
	);
}

/**
 * A PR row whose menu also acts on the PR, with one row for its next step:
 * Merge when it is ready (on a base with a merge queue that joins the queue),
 * Bypass and merge when it is blocked and GitHub lets this account bypass the
 * branch's rules (after a confirmation), else a greyed Merge; Ready for review
 * on a draft, Reopen when closed.
 * Close sits at the end and confirms too. A queued PR is on its way and a
 * stacked layer merges with its stack from the PR tab, so neither shows Merge.
 */
function QuickPRRow({ cloud, copies, facts, hostId, links, pr, row, sessionId }: {
	cloud?: WorkspaceSession["cloud"];
	copies: MenuEntry[];
	facts: PullRequestFacts;
	hostId?: string;
	links: MenuEntry[];
	pr: SessionPRSummary;
	row: QuickRowProps;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [confirm, setConfirm] = useState<{ kind: "admin"; expectedHeadSha: string } | { kind: "close" } | null>(null);
	const closeConfirm = () => setConfirm(null);
	const merge = usePRMerge(pr, sessionId, hostId, closeConfirm, cloud);
	const { change } = usePRStateChange(pr, sessionId, hostId, closeConfirm, cloud);
	const busy = merge.isPending || change.isPending;
	const toastError = (title: string) => (error: unknown) => showGlobalToast(title, error instanceof Error ? error.message : undefined, "error");
	const mergeable = pr.state === "open" && facts.stackParent === undefined && !prMergeQueueEntry(pr) && (!cloud || prMergeRoute(pr) === "ao");
	// Read only for a PR the row could merge.
	const canMerge = mergeable && prCanMerge(pr, { noChecks: prHasNoChecks(pr) }) && Boolean(pr.url && pr.headSha);
	const blockReason = mergeable && !canMerge ? prSummaryBlockReason(pr) : undefined;
	// Asked only for a blocked GitHub PR, when the row shows, so the menu opens on its final rows.
	// Bypassing skips checks and reviews, not conflicts, so a conflicting PR never offers it.
	const { canBypass, loading } = usePRMergeAccess(pr, hostId, !cloud && mergeable && !canMerge && blockReason !== "conflict" && pr.provider === "github" && Boolean(pr.headSha));
	const stateChange = (action: "ready" | "reopen") => () => change.mutate(action, { onError: toastError(t(`pr.state.failed.${action}`, { number: pr.number })) });
	const actions: MenuEntry[] = [];
	// Each merge reads the method last picked for the repository in the PR tab
	// (squash until one is) when it runs, so a pick made while this row stayed
	// mounted still counts.
	if (mergeable) {
		if (canMerge) {
			actions.push({ kind: "item", id: "pr-merge", label: t("pr.merge.action"), accelerator: "m", disabled: busy, onSelect: () => merge.mutate({ method: prMergeMethod(pr), expectedHeadSha: pr.headSha }, { onError: toastError(t("pr.merge.failed", { number: pr.number })) }) });
		} else if (canBypass) {
			// Only for an account GitHub lets bypass the rules, and with no
			// letter: bypassing them is never one key away.
			actions.push({ kind: "item", id: "pr-merge-anyway", label: t("pr.merge.admin"), title: t(blockedSentence[blockReason ?? "provider"]), disabled: busy, onSelect: () => { merge.reset(); setConfirm({ kind: "admin", expectedHeadSha: pr.headSha }); } });
		} else {
			actions.push({ kind: "item", id: "pr-merge", label: t("pr.merge.action"), accelerator: "m", disabled: true, title: t(blockedSentence[blockReason ?? "provider"]) });
		}
	}
	if (pr.state === "draft") actions.push({ kind: "item", id: "pr-ready", label: t("pr.state.action.ready"), accelerator: "r", disabled: busy, onSelect: stateChange("ready") });
	if (pr.state === "closed") actions.push({ kind: "item", id: "pr-reopen", label: t("pr.state.action.reopen"), accelerator: "r", disabled: busy, onSelect: stateChange("reopen") });
	const entries: MenuEntry[] = [...links, { kind: "separator", id: "pr-actions-sep" }, ...actions, { kind: "separator", id: "pr-copy-sep" }, ...copies];
	// Closing asks first, as it does in the PR tab; like removing a project, it takes no letter.
	if (pr.state === "open" || pr.state === "draft") {
		entries.push(
			{ kind: "separator", id: "pr-close-sep" },
			{ kind: "item", id: "pr-close", label: t("pr.actions.close"), destructive: true, disabled: busy, onSelect: () => { change.reset(); setConfirm({ kind: "close" }); } },
		);
	}
	return (
		<>
			<QuickRow {...row} menuEntries={entries} menuLoading={loading} />
			<ConfirmDialog
				busy={merge.isPending}
				confirmLabel={t("pr.merge.adminConfirm")}
				description={t("pr.merge.adminConfirmDescription", { number: pr.number })}
				destructive
				error={confirm?.kind === "admin" && merge.error instanceof Error ? merge.error.message : null}
				initialFocus="cancel"
				onConfirm={() => {
					if (confirm?.kind === "admin") merge.mutate({ method: prMergeMethod(pr), expectedHeadSha: confirm.expectedHeadSha, admin: true });
				}}
				onOpenChange={(next) => { if (!next) { setConfirm(null); merge.reset(); } }}
				open={confirm?.kind === "admin"}
				title={t("pr.merge.adminConfirmTitle", { number: pr.number })}
			/>
			<ConfirmDialog
				busy={change.isPending}
				confirmLabel={t("pr.actions.close")}
				description={t("pr.state.confirmCloseDescription", { number: pr.number })}
				destructive
				error={confirm?.kind === "close" && change.error instanceof Error ? change.error.message : null}
				onConfirm={() => change.mutate("close")}
				onOpenChange={(next) => { if (!next) { setConfirm(null); change.reset(); } }}
				open={confirm?.kind === "close"}
				title={t("pr.state.confirmCloseTitle", { number: pr.number })}
			/>
		</>
	);
}

type QuickRowProps = {
	icon: ReactNode;
	label: string;
	/** Quieter text after the label, such as a PR's number after its title. */
	labelDetail?: string;
	/** The label alone on one line; the meta, and `metaEnd` at its far end, on a second line under it. */
	stacked?: boolean;
	/** A long meta ends in an ellipsis instead of squeezing the label out. */
	truncateMeta?: boolean;
	metaEnd?: ReactNode;
	count?: number;
	meta?: ReactNode;
	title?: string;
	metaClassName?: string;
	badge?: boolean;
	muted?: boolean;
	/** A chevron at the row's end: the row opens a tab of the panel. */
	arrow?: boolean;
	onClick: (event: MouseEvent<HTMLButtonElement>) => void;
	testId: string;
	/** Rows of a right-click menu on the row; none, no menu. */
	menuEntries?: MenuEntry[];
	menuLoading?: boolean;
	/** What the row carries when dragged onto a chat (a pull request); none, it does not drag. */
	drag?: ReturnType<typeof pullRequestDragProps>;
	rowRef?: Ref<HTMLButtonElement>;
};

function QuickRow({
	icon,
	label,
	labelDetail,
	count,
	meta,
	metaClassName,
	badge,
	muted = false,
	arrow = false,
	onClick,
	testId,
	title,
	stacked = false,
	truncateMeta = false,
	metaEnd,
	menuEntries,
	menuLoading = false,
	drag,
	rowRef,
}: QuickRowProps) {
	const marquee = useTitleMarquee();
	const [pendingMenu, setPendingMenu] = useState<{ target: HTMLElement; clientX: number; clientY: number } | null>(null);
	useEffect(() => {
		if (!pendingMenu) return;
		const cancel = () => setPendingMenu(null);
		if (!menuLoading) {
			cancel();
			const { target, clientX, clientY } = pendingMenu;
			target.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX, clientY, button: 2 }));
			return;
		}
		const controller = new window.AbortController();
		for (const type of ["pointerdown", "keydown", "scroll", "blur"]) {
			window.addEventListener(type, cancel, { capture: true, signal: controller.signal });
		}
		return () => controller.abort();
	}, [menuLoading, pendingMenu]);
	const [openEntries, setOpenEntries] = useState<MenuEntry[] | null>(null);
	const row = (
		<Pressable
			className={cn(
				// The row stays lit while its right-click menu is open.
				"group flex w-full min-w-0 justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-interactive-hover data-[state=open]:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
				"items-center",
				muted ? "text-muted-foreground hover:text-foreground" : "text-foreground hover:text-foreground",
			)}
			data-muted={muted ? "true" : undefined}
			data-quick-details-row=""
			data-testid={testId}
			onClick={onClick}
			ref={rowRef}
			title={title}
			type="button"
			{...drag}
		>
			{stacked ? (
				<span className="grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-0.5">
					{icon}
					<span className="flex min-w-0 items-baseline gap-1" data-quick-row-label="">
						{/* No ellipsis: a title that doesn't fit fades out and, while hovered, slides to its end, as the sidebar's session titles do. */}
						<span className="session-title min-w-0" ref={marquee.boxRef}>
							<span className="session-title-track" ref={marquee.textRef}>{label}</span>
						</span>
						{labelDetail ? <span className="shrink-0 text-muted-foreground group-hover:text-foreground">{labelDetail}</span> : null}
					</span>
					<span className="col-span-2 flex min-h-4 min-w-0 items-center justify-between gap-2 text-xs" data-quick-row-meta="">
						{meta ? <span className={cn("min-w-0", metaClassName ?? "text-passive group-hover:text-muted-foreground")}>{meta}</span> : <span />}
						{metaEnd}
					</span>
				</span>
			) : (
				<span className={cn("flex min-w-0 items-center gap-2", truncateMeta && "max-w-3/5 shrink-0")}>
					{icon}
					<span className="truncate">{label}</span>
					{labelDetail ? <span className="shrink-0 text-passive group-hover:text-muted-foreground">{labelDetail}</span> : null}
				</span>
			)}
			{stacked ? null : <span className={cn("flex items-center gap-1.5", truncateMeta ? "min-w-0" : "shrink-0")}>
				{badge ? <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" /> : null}
				{meta ? <span className={cn("text-xs", truncateMeta && "truncate", metaClassName ?? "text-passive group-hover:text-muted-foreground")}>{meta}</span> : null}
				{count !== undefined && count > 0 ? (
					<span className="font-mono text-xs tabular-nums text-passive group-hover:text-muted-foreground">{count}</span>
				) : null}
				{arrow ? <ChevronRight aria-hidden="true" className="size-icon-sm text-passive group-hover:text-muted-foreground" /> : null}
			</span>}
		</Pressable>
	);
	if (!menuEntries?.length) return row;
	return (
		<ContextMenu onOpenChange={(open) => setOpenEntries(open ? menuEntries : null)}>
			<ContextMenuTrigger
				asChild
				onContextMenu={(event) => {
					if (!menuLoading) return;
					event.preventDefault();
					event.stopPropagation();
					setPendingMenu({ target: event.currentTarget, clientX: event.clientX, clientY: event.clientY });
				}}
			>
				{row}
			</ContextMenuTrigger>
			<ContextMenuContent className="min-w-40">
				<MenuEntries entries={openEntries ?? menuEntries} />
			</ContextMenuContent>
		</ContextMenu>
	);
}

type QuickDetailsTransitionKind = "slide" | "handover";

function useQuickDetailsMotion(sessionKey: string, isOpen: boolean, inspectorOpen = false) {
	const prefersReducedMotion = useReducedMotion();
	const [motionState, setMotionState] = useState<{
		sessionKey: string;
		isOpen: boolean;
		inspectorOpen: boolean;
		animate: boolean;
		transition: QuickDetailsTransitionKind;
	}>({
		sessionKey,
		isOpen,
		inspectorOpen,
		animate: false,
		transition: "slide",
	});

	if (
		motionState.sessionKey !== sessionKey ||
		motionState.isOpen !== isOpen ||
		motionState.inspectorOpen !== inspectorOpen
	) {
		const sameSession = motionState.sessionKey === sessionKey;
		const visibilityChanged = motionState.isOpen !== isOpen;
		const inspectorChanged = motionState.inspectorOpen !== inspectorOpen;
		setMotionState({
			sessionKey,
			isOpen,
			inspectorOpen,
			// Handing over with the right sidebar is instant: the card hides the
			// frame the sidebar opens and is back the frame it closes.
			animate: sameSession && (visibilityChanged ? !inspectorChanged : motionState.animate),
			transition:
				sameSession && visibilityChanged
					? inspectorChanged
						? "handover"
						: "slide"
					: sameSession
						? motionState.transition
						: "slide",
		});
	}

	useEffect(() => {
		if (!motionState.animate) return;
		const timer = window.setTimeout(
			() => setMotionState((state) => (state === motionState ? { ...state, animate: false } : state)),
			INSPECTOR_SPRING_MS + 100,
		);
		return () => window.clearTimeout(timer);
	}, [motionState]);

	const animate = !prefersReducedMotion && motionState.animate;
	return {
		animate,
		motionMode: animate ? ("animated" as const) : ("instant" as const),
		transition: motionState.transition,
	};
}

/**
 * Floating Quick Details card pinned to the top-right of the right-rail canvas
 * with equal top and right spacing (`10px`).
 * - When `embedded` is true (hosted inside `SessionInspectorRail`), the shared
 *   right rail owns the single flex gap and all horizontal motion (sliding on
 *   open/close and smoothly morphing width on Quick Details <-> right sidebar
 *   handover), while this card cross-fades cleanly in place.
 * - When `embedded` is false (standalone usage/tests), the card renders its own
 *   optional gap and slide transition.
 */
export function SessionQuickDetailsFloatingPanel({
	sessionKey,
	isOpen,
	reserveSpace,
	inspectorOpen = false,
	embedded = false,
	includeGap = !embedded,
	topOffset = QUICK_DETAILS_INSET_PX,
	maxHeight = `calc(100% - ${QUICK_DETAILS_INSET_PX * 2}px)`,
	onDismiss,
	onVisibleChange,
	children,
}: {
	sessionKey: string;
	isOpen: boolean;
	reserveSpace: boolean;
	inspectorOpen?: boolean;
	/** True when hosted inside the shared SessionInspectorRail container. */
	embedded?: boolean;
	includeGap?: boolean;
	topOffset?: string | number;
	maxHeight?: string;
	onDismiss?: () => void;
	onVisibleChange?: (visible: boolean) => void;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const workerLabels = useWorkerLabels();
	const cardRef = useRef<HTMLElement>(null);
	const { animate, motionMode, transition } = useQuickDetailsMotion(sessionKey, isOpen, inspectorOpen);

	// Mount lazily on first open for a session, then keep mounted so artifact
	// previews never flash fallbacks while sliding in or out.
	const [mountedSession, setMountedSession] = useState<string | null>(isOpen ? sessionKey : null);
	if (isOpen && mountedSession !== sessionKey) setMountedSession(sessionKey);
	const [settledClosed, setSettledClosed] = useState(!isOpen);
	if (isOpen && settledClosed) setSettledClosed(false);

	// In narrow (floating overlay) mode, dismiss on Escape or clicking outside
	// the card (ignoring the topbar triggers and portaled Radix menus/dialogs).
	useEffect(() => {
		if (!isOpen || reserveSpace || !onDismiss) return;
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (document.querySelector("[data-radix-popper-content-wrapper], [role='dialog'], [role='menu']")) return;
			onDismiss();
		};
		const handlePointerDown = (event: PointerEvent) => {
			const target = event.target as HTMLElement | null;
			if (!target) return;
			if (cardRef.current?.contains(target)) return;
			// Only a click in this session's own area dismisses it. Quick Details is
			// global, so a click elsewhere in the app (the sidebar switching to
			// another session) must not turn it off for every session.
			const area = cardRef.current?.closest(".session-split");
			if (!area?.contains(target)) return;
			if (target.closest('[data-testid="quick-details-trigger"], [data-telemetry-id="topbar.inspector"]')) return;
			if (target.closest("[data-radix-popper-content-wrapper], [role='dialog'], [role='menu']")) return;
			onDismiss();
		};
		document.addEventListener("keydown", handleKeyDown);
		document.addEventListener("pointerdown", handlePointerDown);
		return () => {
			document.removeEventListener("keydown", handleKeyDown);
			document.removeEventListener("pointerdown", handlePointerDown);
		};
	}, [isOpen, onDismiss, reserveSpace]);

	useLayoutEffect(() => {
		if (isOpen || settledClosed) return;
		if (!animate) {
			setSettledClosed(true);
			return;
		}
		const card = cardRef.current;
		const expectedProp = transition === "handover" ? "opacity" : "transform";
		const onTransitionEnd = (event: TransitionEvent) => {
			if (event.target === card && event.propertyName === expectedProp) setSettledClosed(true);
		};
		card?.addEventListener("transitionend", onTransitionEnd);
		const fallbackTimer = window.setTimeout(() => setSettledClosed(true), INSPECTOR_SPRING_MS + 100);
		return () => {
			card?.removeEventListener("transitionend", onTransitionEnd);
			window.clearTimeout(fallbackTimer);
		};
	}, [animate, isOpen, settledClosed, transition]);

	const hidden = !isOpen && settledClosed;
	useLayoutEffect(() => {
		const slot = cardRef.current?.querySelector<HTMLElement>("[data-quick-details-connectors-slot]");
		if (!slot) return;
		if (isOpen || settledClosed || !animate) {
			slot.style.height = "";
			slot.style.overflow = "";
			return;
		}
		slot.style.height = `${slot.getBoundingClientRect().height}px`;
		slot.style.overflow = "hidden";
		return () => {
			slot.style.height = "";
			slot.style.overflow = "";
		};
	}, [animate, isOpen, settledClosed]);
	useLayoutEffect(() => {
		onVisibleChange?.(!hidden);
	}, [hidden, onVisibleChange]);
	useLayoutEffect(() => () => {
		onVisibleChange?.(false);
	}, [onVisibleChange]);

	return (
		<>
			{includeGap ? (
				<div
					aria-hidden="true"
					className="relative shrink-0"
					data-motion={motionMode}
					data-slot="quick-details-gap"
					style={{ width: isOpen && reserveSpace ? QUICK_DETAILS_RESERVE_PX : 0 }}
				/>
			) : null}
			<aside
				aria-hidden={hidden}
				aria-label={t(workerLabels ? "worker.details" : "quickDetails.aria")}
				className={cn(
					"board-scrollbar absolute z-[calc(var(--z-chrome)-1)] overflow-x-hidden overflow-y-auto border border-border bg-(--quick-details-fill) text-card-foreground shadow-md [--quick-details-fill:color-mix(in_oklch,var(--background)_45%,var(--card))]",
					hidden && "invisible",
				)}
				data-embedded={embedded ? "true" : undefined}
				data-mode={reserveSpace ? "docked" : "floating"}
				data-motion={motionMode}
				// Read by the session content's padding transition (styles.css). A rare
				// attribute keeps that `:has()` from re-checking the chat on every row.
				data-quick-details-slide={motionMode === "animated" && transition === "slide" ? "" : undefined}
				data-settled={settledClosed ? "true" : "false"}
				data-slot="quick-details-card"
				data-state={isOpen ? "expanded" : "collapsed"}
				data-testid="panel-quick-details"
				data-transition={transition}
				inert={hidden}
				ref={cardRef}
				style={{
					top: topOffset,
					right: QUICK_DETAILS_INSET_PX,
					width: QUICK_DETAILS_WIDTH_PX,
					maxHeight,
					borderRadius: `var(--quick-details-radius, calc(var(--radius-md) + ${QUICK_DETAILS_INNER_PADDING_PX}px))`,
				}}
			>
				{mountedSession === sessionKey ? children : null}
			</aside>
		</>
	);
}

/** Topbar trigger button for toggling the floating Quick Details panel. */
export function SessionQuickDetailsTrigger({
	isOpen,
	onToggle,
}: {
	isOpen: boolean;
	onToggle: () => void;
}) {
	const { t } = useTranslation();
	const label = useOrchestratorV2Cached()
		? t("quickDetails.label")
		: t(isOpen ? "quickDetails.close" : "quickDetails.open");

	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					aria-expanded={isOpen}
					aria-label={label}
					aria-pressed={isOpen}
					data-testid="quick-details-trigger"
					onClick={onToggle}
					size="icon-sm"
					style={noDragStyle}
					type="button"
					variant="quiet"
				>
					<Settings2 aria-hidden="true" className="size-icon-sm" />
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{label}</TooltipContent>
		</Tooltip>
	);
}

/** The last row of a capped list, shaped like the rows above it: the chevron sits in their icon column. */
function QuickShowMore({ grouped = false, expanded, onToggle, testId }: { grouped?: boolean; expanded: boolean; onToggle: () => void; testId: string }) {
	const { t } = useTranslation();
	return (
		<Pressable
			aria-expanded={expanded}
			className={cn("group flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-interactive-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60", grouped && "rounded-t-none px-2.5 py-2 focus-visible:ring-inset")}
			data-testid={testId}
			onClick={onToggle}
		>
			<ChevronDown aria-hidden="true" className={cn("size-icon-sm shrink-0 transition-transform", expanded && "rotate-180")} />
			<span className="truncate">{expanded ? t("shell.showLess") : t("shell.showMore")}</span>
		</Pressable>
	);
}

const NEEDS_YOU_LOOK: Record<NeedsYouItem["kind"], { icon: typeof Eye; tone: string; action: "approve" | "answer" | "review" | "merge" | "look" }> = {
	permission: { icon: ShieldQuestion, tone: "text-status-needs-you", action: "approve" },
	question: { icon: CircleHelp, tone: "text-caution", action: "answer" },
	review: { icon: Eye, tone: "text-caution", action: "review" },
	merge: { icon: GitPullRequest, tone: "text-success", action: "merge" },
	failed: { icon: CircleX, tone: "text-destructive", action: "look" },
	stuck: { icon: CircleAlert, tone: "text-status-needs-you", action: "look" },
};

/** What waits for the user, in the daemon's order. Permission requests come first and are never behind Show more. */
export function NeedsYouSection({ items, onOpen, onOpenPR, tooltipSide = "left" }: {
	items: readonly NeedsYouItem[];
	onOpen?: (item: NeedsYouItem, options?: SessionOpenOptions) => void;
	onOpenPR: (url: string, event?: { metaKey: boolean; ctrlKey: boolean }) => void;
	tooltipSide?: "left" | "right";
}) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const permissions = items.filter((item) => item.kind === "permission").length;
	const limit = permissions + NEEDS_YOU_LIMIT;
	return (
		<>
			<div className="mx-2 my-1.5 border-t border-border" data-quick-details-divider="" />
			<div data-testid="quick-details-needs-you">
				<div className="flex items-center gap-2 px-2 pt-1.5 pb-1 text-xs text-muted-foreground">
					<span className="min-w-0 flex-1 truncate">{t("needsYou.title")}</span>
					<span className="font-mono tabular-nums text-passive">{items.length}</span>
				</div>
				<div className="m-0.5 flex flex-col divide-y divide-border overflow-hidden rounded-md bg-foreground/4">
					{(expanded ? items : items.slice(0, limit)).map((item) => (
						<NeedsYouRow item={item} key={item.id} onOpen={onOpen} onOpenPR={onOpenPR} tooltipSide={tooltipSide} />
					))}
					{items.length > limit ? (
						<QuickShowMore grouped expanded={expanded} onToggle={() => setExpanded((current) => !current)} testId="quick-details-needs-you-overflow-toggle" />
					) : null}
				</div>
			</div>
		</>
	);
}

function NeedsYouRow({ item, onOpen, onOpenPR, tooltipSide }: {
	item: NeedsYouItem;
	onOpen?: (item: NeedsYouItem, options?: SessionOpenOptions) => void;
	onOpenPR: (url: string, event?: { metaKey: boolean; ctrlKey: boolean }) => void;
	tooltipSide: "left" | "right";
}) {
	const { t } = useTranslation();
	const look = NEEDS_YOU_LOOK[item.kind];
	const Icon = look.icon;
	const title = item.title || t(`needsYou.untitled.${item.kind}`);
	const action = t(`needsYou.action.${look.action}`);
	const { prUrl } = item;
	const shownTitle = item.kind === "review" || item.kind === "merge" ? prDisplayTitle(title) : title;
	const wait = item.since ? formatTimeCompact(item.since) : "";
	const prNumber = prUrl ? /\/(?:pull|merge_requests)\/(\d+)/.exec(prUrl)?.[1] : undefined;
	return (
		<div className="relative hover:bg-interactive-hover" data-kind={item.kind} data-testid="quick-details-needs-you-row">
			<Tooltip>
				<TooltipTrigger asChild>
					<Pressable
						className="flex w-full min-w-0 items-start gap-2 rounded-md px-2.5 py-2 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
						onClick={(event) => (opensInMainView(event) ? onOpen?.(item, { mainView: true }) : onOpen?.(item))}
					>
						<span className="flex h-lh shrink-0 items-center"><Icon aria-hidden="true" className={cn("size-icon-sm", look.tone)} /></span>
						<span className="flex min-w-0 flex-1 flex-col gap-0.5">
							<span className="flex min-w-0 items-end gap-1">
								<span className="line-clamp-2 min-w-0 break-words">{shownTitle}</span>
								{item.more ? <span className="shrink-0 text-muted-foreground">{t("needsYou.more", { more: item.more })}</span> : null}
							</span>
							<span className="flex min-w-0 text-xs text-muted-foreground">
								{prNumber ? <span className="shrink-0 whitespace-pre tabular-nums">{t("pr.others.short", { number: prNumber })}<span className="text-passive">{" · "}</span></span> : null}
								<span className="truncate">{item.sessionName}</span>
								{wait ? <span className="shrink-0 whitespace-pre text-passive">{item.sessionName ? ` · ${wait}` : wait}</span> : null}
								<span aria-hidden={prUrl ? true : undefined} className={cn("ml-auto shrink-0 pl-2", prUrl ? "invisible" : look.tone)}>{action}</span>
							</span>
						</span>
					</Pressable>
				</TooltipTrigger>
				<TooltipContent className="max-w-80 whitespace-pre-wrap break-words" side={tooltipSide}>{item.text || title}</TooltipContent>
			</Tooltip>
			{prUrl ? (
				<Pressable
					aria-label={t("needsYou.openPR", { action, title })}
					className={cn("absolute right-1 bottom-1 rounded-sm px-1.5 py-1 text-xs hover:underline focus-visible:ring-2 focus-visible:ring-ring/60", look.tone)}
					onClick={(event) => onOpenPR(prUrl, event)}
				>
					{action}
				</Pressable>
			) : null}
		</div>
	);
}

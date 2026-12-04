import { hashKey, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { branchTopic, limitBoardPullRequests } from "@aoagents/product-ui";
import { useReducedMotion } from "motion/react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
	CheckWaves,
	CircleCheck,
	CircleX,
	FileDiff,
	GitBranch,
	GitMerge,
	GitPullRequest,
	GitPullRequestClosed,
	GitPullRequestDraft,
	List,
	MoreHorizontal,
	Package,
	Settings2,
} from "@/components/app-icons";
import { useCloudCp } from "../hooks/useCloudCp";
import { conversationModelsQueryKey, conversationQueryKey } from "../hooks/useConversation";
import {
	isChangedWorkspaceFile,
	sessionWorkspaceFilesQueryOptions,
	type WorkspaceFilesResponse,
} from "../hooks/useSessionWorkspaceFiles";
import { agentModelDisplayLabel } from "../lib/agent-model-choices";
import { agentLabel } from "../lib/agent-options";
import type { ArtifactRow } from "../lib/artifacts";
import { aoBridge } from "../lib/bridge";
import { prDisplayTitle, prQuickStatus, prReviewers, samePRUrl, type PRQuickStatus } from "../lib/pr-display";
import { useSessionScmSummary } from "../hooks/useSessionScmSummary";
import { openPR as openPRInSession } from "../lib/pr-tabs";
import { claudeModelName } from "../lib/cloud-model-catalog";
import { sessionUiKey } from "../lib/hosts";
import { isMacPlatform } from "../lib/platform";
import { sessionBranchPresentation } from "../lib/session-branch";
import { cn } from "../lib/utils";
import { useUiStore, type InspectorView } from "../stores/ui-store";
import { answeringModel, type ChatModel, type ConversationSnapshot } from "../types/conversation";
import {
	sessionDeliverables,
	sessionWorkspaceReady,
	sortedPRs,
	STANDALONE_WORKSPACE_ID,
	type PRState,
	type SessionArtifact,
	type WorkspaceSession,
} from "../types/workspace";
import { AgentAvatar } from "./AgentAvatar";
import { PRAvatar } from "./PRComments";
import { ArtifactThumbnail } from "./ArtifactThumbnail";
import { SubagentIcon } from "./icons";
import { MenuKitContext, dropdownMenuKit } from "./menu-model";
import { SessionContextMenuItems, useCopyToClipboard } from "./SessionContextMenuItems";
import { INSPECTOR_SPRING_MS } from "./SessionInspectorRail";
import { BOARD_ARTIFACT_EXPANDED_LIMIT, BOARD_ARTIFACT_LIMIT } from "./SessionsBoardAdapters";
import { formatEffortLabel } from "./settings/EffortPicker";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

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

const noDragStyle = isMacPlatform() ? ({ WebkitAppRegion: "no-drag" } as CSSProperties) : undefined;
const numberFormat = new Intl.NumberFormat();

const prIcons: Record<PRState, { icon: typeof GitPullRequest; className: string }> = {
	open: { icon: GitPullRequest, className: "text-success" },
	draft: { icon: GitPullRequestDraft, className: "text-passive" },
	merged: { icon: GitMerge, className: "text-status-merged" },
	closed: { icon: GitPullRequestClosed, className: "text-error" },
};

export type SessionQuickDetailsProps = {
	session: WorkspaceSession;
	hostId?: string;
	orchestrator: boolean;
	subagentsAvailable: boolean;
	previewLive?: boolean;
	onOpenArtifact?: (target: { feedback?: boolean; path: string }) => void;
	onOpenInspectorView: (view: InspectorView) => void;
	onClose?: () => void;
	onRequestArchive?: () => void;
};

function useSessionDiffStats(session: WorkspaceSession, orchestrator: boolean, hostId?: string) {
	const localEnabled = !orchestrator && !session.cloud && !session.needsResume && sessionWorkspaceReady(session);
	const localQuery = useQuery({
		...sessionWorkspaceFilesQueryOptions(session.id, undefined, hostId),
		enabled: localEnabled,
		refetchInterval: false,
	});
	const { client: cloudClient, ready: cloudReady, baseUrl: cloudBaseUrl } = useCloudCp(Boolean(session.cloud));
	const cloudOrgId = session.cloud?.orgId;
	const cloudQuery = useQuery({
		queryKey: ["cloud-workspace-review", cloudBaseUrl, cloudOrgId ?? "", session.id, "summary"],
		enabled: !orchestrator && cloudReady && Boolean(session.cloud) && Boolean(cloudOrgId) && session.runtimeConnected === true,
		refetchInterval: 5_000,
		queryFn: () => cloudClient.getWorkspaceReview(cloudOrgId!, session.id),
	});

	if (session.cloud) {
		const summary = cloudQuery.data?.summary;
		return summary
			? { files: summary.files, additions: summary.additions, deletions: summary.deletions, loaded: true }
			: { files: 0, additions: 0, deletions: 0, loaded: false };
	}

	const data: WorkspaceFilesResponse | undefined = localQuery.data;
	if (!data) {
		const fallback = session.changedFiles ?? [];
		if (fallback.length > 0) {
			return {
				files: fallback.length,
				additions: fallback.reduce((total, f) => total + f.additions, 0),
				deletions: fallback.reduce((total, f) => total + f.deletions, 0),
				loaded: true,
			};
		}
		return { files: 0, additions: 0, deletions: 0, loaded: false };
	}

	const changed = data.files.filter(isChangedWorkspaceFile);
	return {
		files: changed.length,
		additions: changed.reduce((total, f) => total + (f.additions ?? 0), 0),
		deletions: changed.reduce((total, f) => total + (f.deletions ?? 0), 0),
		loaded: true,
	};
}

const EMPTY_CHAT_MODELS: ChatModel[] = [];

/**
 * Subscribe reactively to a TanStack Query cache entry without creating a
 * QueryObserver (safe for keys owned by `useInfiniteQuery`).
 */
function useCachedQueryData<T>(queryKey: readonly unknown[]): T | undefined {
	const queryClient = useQueryClient();
	const keyHash = hashKey(queryKey);
	const subscribe = useCallback(
		(onStoreChange: () => void) =>
			queryClient.getQueryCache().subscribe((event) => {
				if (event.query.queryHash === keyHash) onStoreChange();
			}),
		[keyHash, queryClient],
	);
	return useSyncExternalStore(subscribe, () => queryClient.getQueryData<T>(queryKey));
}

/**
 * Compact floating quick-details card for a session: project & branch header +
 * `...` menu, `Changes +X -Y`, separate status and agent/model rows, PR row,
 * artifact thumbnail previews, and quick Inspector links.
 */
export const SessionQuickDetailsPanel = memo(function SessionQuickDetailsPanel({
	session,
	hostId: hostIdProp,
	orchestrator,
	subagentsAvailable,
	previewLive = true,
	onOpenArtifact,
	onOpenInspectorView,
	onRequestArchive,
}: SessionQuickDetailsProps) {
	const { t } = useTranslation();
	const copyToClipboard = useCopyToClipboard();
	const hostId = hostIdProp ?? session.hostId;
	const uiSessionId = sessionUiKey(session.id, hostId);
	// Capped like the board's cards; each list expands in place.
	const [prsExpanded, setPrsExpanded] = useState(false);
	const [artifactsExpanded, setArtifactsExpanded] = useState(false);

	const artifactsUnseen = useUiStore((state) => Boolean(state.inspectorSessions[uiSessionId]?.artifactsUnseen));

	const diff = useSessionDiffStats(session, orchestrator, hostId);
	const snapshot = useCachedQueryData<InfiniteData<ConversationSnapshot>>(conversationQueryKey(session.id, hostId))?.pages[0];
	const cachedModels = useCachedQueryData<ChatModel[]>(conversationModelsQueryKey(session.id, hostId)) ?? EMPTY_CHAT_MODELS;
	const rawModel = snapshot?.settings ? answeringModel(snapshot) : snapshot?.modelReroute?.toModel;
	const strippedModel = rawModel ? rawModel.slice(rawModel.lastIndexOf("/") + 1).replace(/\[.*$/, "") : undefined;
	const matchedModel = strippedModel
		? cachedModels.find((entry) => entry.id === rawModel || entry.id === strippedModel)
		: undefined;
	const modelLabel = strippedModel
		? agentModelDisplayLabel(
			session.provider,
			matchedModel?.displayName ?? claudeModelName(strippedModel) ?? strippedModel,
		)
		: undefined;
	const rawEffort = snapshot?.settings?.reasoningEffort || matchedModel?.defaultEffort;
	const effortLabel = rawEffort ? formatEffortLabel(rawEffort, t) : undefined;

	const providerName = agentLabel(session.provider);

	const { branch } = sessionBranchPresentation(session);
	const showBranch = !orchestrator && Boolean(branch);
	const prs = sortedPRs(session);
	const limitedPrs = limitBoardPullRequests(prs);
	const visiblePrs = prsExpanded || limitedPrs.hiddenCount === 0 ? prs : limitedPrs.visible;
	// The session's PR summary has each PR's title and lists its checks, so a row
	// can name the PR and say how far its checks have got. The sidebar reads the
	// same cached query.
	const scmSummary = useSessionScmSummary(
		session.id,
		prs.length > 0,
		session.cloud?.orgId,
		session.cloud ? session.autoInjectCI === true : false,
		hostId,
	);
	const prSummary = (url: string) => scmSummary.data?.prs.find((summary) => samePRUrl(summary.url, url));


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

	// A local session's PR opens in the right sidebar's PR tab; a Cloud one, which
	// has no PR view there, on its provider.
	// ⌘-click (Ctrl-click off macOS) opens it on its provider instead, as a link would.
	const openPR = (url: string, event?: { metaKey: boolean; ctrlKey: boolean }, browserUrl = url) => {
		if (!url) return;
		const inBrowser = Boolean(event && (isMacPlatform() ? event.metaKey : event.ctrlKey));
		if (!session.cloud && !inBrowser) {
			openPRInSession(uiSessionId, url);
			return;
		}
		void aoBridge.app.openExternal(browserUrl).catch(() => undefined);
	};

	return (
		<div
			className="flex min-w-0 flex-col select-none"
			data-testid="session-quick-details-content"
			style={{ padding: QUICK_DETAILS_INNER_PADDING_PX }}
		>
			{/* Header: project name + branch + "..." actions */}
			<div className="flex items-start justify-between gap-2 px-2 py-1.5">
				<div className="min-w-0 flex-1">
					<div className="truncate text-sm font-medium text-muted-foreground" title={title}>
						{title}
					</div>
					{showBranch && branch ? (
						<button
							aria-label={t("command.copyBranch")}
							className="mt-1 inline-flex max-w-full min-w-0 items-center gap-2 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
							onClick={() => copyToClipboard(branch)}
							title={branch}
							type="button"
						>
							<span className="inline-flex size-icon-sm shrink-0 items-center justify-center">
								<GitBranch aria-hidden="true" className="size-3 shrink-0" />
							</span>
							<span className="min-w-0 truncate">{branchTopic(branch)}</span>
						</button>
					) : null}
				</div>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							aria-label={t("quickDetails.actions")}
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
			</div>

			{/* Primary row: Changes +X -Y */}
			{showChanges ? (
				<button
					className="group flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
					data-quick-details-row=""
					data-testid="quick-details-changes-row"
					onClick={() => jumpTo("files")}
					type="button"
				>
					<span className="flex min-w-0 items-center gap-2 text-foreground/85 group-hover:text-foreground">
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
							{diff.additions > 0 ? <span className="text-success">+{numberFormat.format(diff.additions)}</span> : null}
							{diff.deletions > 0 ? <span className="text-error">-{numberFormat.format(diff.deletions)}</span> : null}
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
				</button>
			) : null}

			{/* Divider */}
			<div className="mx-2 my-1.5 border-t border-border" data-quick-details-divider="" />

			{/* Session details: agent/model row */}
			<div
				className="flex min-w-0 items-center justify-between gap-2 px-2 py-1.5 text-sm text-foreground"
				data-quick-details-static-row=""
				data-testid="quick-details-agent-row"
				title={[providerName, modelLabel ?? rawModel, effortLabel].filter(Boolean).join(" · ")}
			>
				<span className="inline-flex min-w-0 items-center gap-2">
					<span className="inline-flex size-icon-sm shrink-0 items-center justify-center">
						<AgentAvatar className="size-3.5 shrink-0" decorative provider={session.provider} />
					</span>
					<span className="truncate">{providerName}</span>
				</span>
				{modelLabel || effortLabel ? (
					<span className="inline-flex min-w-0 shrink items-baseline gap-1 text-xs" data-testid="quick-details-agent">
						{modelLabel ? <span className="truncate text-muted-foreground">{modelLabel}</span> : null}
						{effortLabel ? <span className="shrink-0 text-passive">{effortLabel}</span> : null}
					</span>
				) : null}
			</div>

			{/* Pull Requests */}
			{prs.length > 0 ? (
				<>
					<div className="mx-2 my-1.5 border-t border-border" data-quick-details-divider="" />
					<div className="flex flex-col gap-0.5" data-testid="quick-details-prs-section">
						{visiblePrs.map((pr) => {
							const PrIcon = prIcons[pr.state].icon;
							const summary = prSummary(pr.url);
							const status = prQuickStatus(pr, summary?.ci.checks);
							const number = t("pr.others.short", { number: pr.number });
							const fullTitle = summary?.title?.trim();
							const title = fullTitle ? prDisplayTitle(fullTitle) : undefined;
							// Everyone who has reviewed or commented, from their submitted reviews: a
							// request still unanswered isn't shown, and a re-request doesn't hide
							// someone who already answered.
							const submitted = new Set((summary?.review?.reviews ?? []).map((review) => review.reviewerId));
							const reviewers = submitted.size > 0 ? prReviewers(summary!).filter((reviewer) => submitted.has(reviewer.login)) : [];
							const checksMeta = status.checks ? <QuickChecksMeta checks={status.checks} label={status.label} /> : status.label;
							return (
								<QuickRow
									icon={<PrIcon aria-hidden="true" className={cn("size-icon-sm shrink-0", prIcons[pr.state].className)} />}
									key={pr.url || pr.number}
									label={title || number}
									labelDetail={title ? number : undefined}
									meta={reviewers.length > 0 ? (
										<span className="inline-flex items-center gap-2">
											<QuickReviewers reviewers={reviewers} />
											{checksMeta}
										</span>
									) : checksMeta}
									metaClassName={status.className}
									title={fullTitle ? `${fullTitle} ${number}` : undefined}
									wrap
									onClick={(event) => openPR(pr.url, event, summary?.htmlUrl || pr.url)}
									testId="quick-details-pr-row"
								/>
							);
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

			{/* Artifacts with thumbnail previews */}
			{artifactCount > 0 ? (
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
							<div className="-mt-1 flex flex-wrap items-center gap-x-3 pb-1">
								<QuickOverflowToggle
									expanded={artifactsExpanded}
									moreLabel={t("shell.moreArtifacts", { count: artifactCount - BOARD_ARTIFACT_LIMIT })}
									onToggle={() => setArtifactsExpanded((current) => !current)}
									testId="quick-details-artifact-overflow-toggle"
								/>
								{artifactsExpanded && artifactCount > BOARD_ARTIFACT_EXPANDED_LIMIT ? (
									<button
										className="rounded-sm px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
										onClick={() => jumpTo("artifacts")}
										type="button"
									>
										{t("shell.openArtifactsInInspector")}
									</button>
								) : null}
							</div>
						) : null}
					</div>
				</>
			) : null}

			{/* Quick Inspector links */}
			<div className="mx-2 my-1.5 border-t border-border" data-quick-details-divider="" />
			<div className="flex flex-col gap-0.5">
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
						label={t("inspector.subagents")}
						onClick={() => jumpTo("subagents")}
						testId="quick-details-link-subagents"
					/>
				) : null}
				<QuickRow
					icon={<List aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />}
					label={t("quickDetails.viewAll")}
					muted
					onClick={() => jumpTo("summary")}
					testId="quick-details-link-summary"
				/>
			</div>
		</div>
	);
});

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
	return (
		<button
			className="group flex min-w-0 flex-col gap-1.5 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
			data-testid="quick-details-artifact-preview"
			onClick={onOpen}
			title={artifact.path}
			type="button"
		>
			<span className="relative block aspect-[16/10] w-full overflow-hidden rounded-md bg-background ring-1 ring-border group-hover:ring-foreground/25" data-quick-details-preview="">
				<ArtifactThumbnail
					key={`${row.rawUrl}:${row.inlineUrl}:${row.updatedAt}`}
					previewLive={previewLive}
					row={row}
				/>
			</span>
			<span className="truncate text-caption text-muted-foreground group-hover:text-foreground">
				{artifact.name}
			</span>
		</button>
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
		<button
			aria-expanded={expanded}
			className="self-start rounded-sm px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
			data-testid={testId}
			onClick={onToggle}
			type="button"
		>
			{expanded ? t("shell.showLess") : moreLabel}
		</button>
	);
}

/** Reviewers' avatars, overlapping, at most three then "+N". */
function QuickReviewers({ reviewers }: { reviewers: readonly { login: string; bot?: boolean }[] }) {
	const { t } = useTranslation();
	const shown = reviewers.slice(0, QUICK_REVIEWERS_SHOWN);
	const more = reviewers.length - shown.length;
	const label = t("quickDetails.reviewedBy", { names: reviewers.map((reviewer) => reviewer.login).join(", ") });
	return (
		<span aria-label={label} className="inline-flex items-center" data-testid="quick-details-pr-reviewers" role="img" title={label}>
			{shown.map((reviewer, index) => (
				<span
					className={cn("inline-flex shrink-0 rounded-full ring-1 ring-(--quick-details-fill)", index > 0 && "-ml-1")}
					key={reviewer.login}
				>
					<PRAvatar bot={reviewer.bot} name={reviewer.login} size="sm" />
				</span>
			))}
			{more > 0 ? <span aria-hidden="true" className="ml-1 tabular-nums text-muted-foreground">{t("share.people.more", { count: more })}</span> : null}
		</span>
	);
}

const QUICK_REVIEWERS_SHOWN = 3;

/**
 * A PR's checks in little width: a glyph and "2/32", the full wording ("2/32
 * checks failing") read out and shown on hover. A running run's ring fills as
 * its checks pass.
 */
function QuickChecksMeta({ checks, label }: { checks: NonNullable<PRQuickStatus["checks"]>; label: string }) {
	const { state, count, total } = checks;
	const glyph =
		state === "failed" ? <CircleX aria-hidden="true" className="size-3 shrink-0" />
			: state === "passed" ? <CircleCheck aria-hidden="true" className="size-3 shrink-0" />
				: <QuickChecksRing fraction={total > 0 ? count / total : 0} />;
	return (
		<span className="inline-flex items-center gap-1" data-checks-state={state} title={label}>
			{glyph}
			<span aria-hidden="true" className="tabular-nums">{count}/{total}</span>
			<span className="sr-only">{label}</span>
		</span>
	);
}

function QuickChecksRing({ fraction }: { fraction: number }) {
	const circumference = 2 * Math.PI * 4.5;
	return (
		<svg aria-hidden="true" className="size-3 shrink-0 -rotate-90" viewBox="0 0 12 12">
			<circle cx="6" cy="6" fill="none" r="4.5" stroke="currentColor" strokeOpacity={0.3} strokeWidth="1.5" />
			<circle
				cx="6"
				cy="6"
				fill="none"
				r="4.5"
				stroke="currentColor"
				strokeDasharray={`${circumference * Math.min(Math.max(fraction, 0), 1)} ${circumference}`}
				strokeLinecap="round"
				strokeWidth="1.5"
			/>
		</svg>
	);
}

function QuickRow({
	icon,
	label,
	labelDetail,
	count,
	meta,
	metaClassName,
	badge,
	muted = false,
	onClick,
	testId,
	title,
	wrap = false,
}: {
	icon: ReactNode;
	label: string;
	/** Quieter text after the label, such as a PR's number after its title. */
	labelDetail?: string;
	/** Let the label wrap onto a second line (never more) instead of truncating on one. */
	wrap?: boolean;
	count?: number;
	meta?: ReactNode;
	title?: string;
	metaClassName?: string;
	badge?: boolean;
	muted?: boolean;
	onClick: (event: MouseEvent<HTMLButtonElement>) => void;
	testId: string;
}) {
	return (
		<button
			className={cn(
				"group flex w-full min-w-0 cursor-pointer justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
				wrap ? "items-start" : "items-center",
				muted ? "text-muted-foreground hover:text-foreground" : "text-foreground/85 hover:text-foreground",
			)}
			data-muted={muted ? "true" : undefined}
			data-quick-details-row=""
			data-testid={testId}
			onClick={onClick}
			title={title}
			type="button"
		>
			{wrap ? (
				// The icon and the meta sit on the first line; the label and its detail wrap together.
				<span className="flex min-w-0 items-start gap-2">
					<span className="flex h-5 shrink-0 items-center">{icon}</span>
					<span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]" data-quick-row-label="">
						{label}
						{labelDetail ? <span className="text-muted-foreground group-hover:text-foreground/85"> {labelDetail}</span> : null}
					</span>
				</span>
			) : (
				<span className="flex min-w-0 items-center gap-2">
					{icon}
					<span className="truncate">{label}</span>
					{labelDetail ? <span className="shrink-0 text-passive group-hover:text-muted-foreground">{labelDetail}</span> : null}
				</span>
			)}
			<span className={cn("flex shrink-0 items-center gap-1.5", wrap && "h-5")}>
				{badge ? <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" /> : null}
				{meta ? <span className={cn("text-xs", metaClassName ?? "text-passive group-hover:text-muted-foreground")}>{meta}</span> : null}
				{count !== undefined && count > 0 ? (
					<span className="font-mono text-xs tabular-nums text-passive group-hover:text-muted-foreground">{count}</span>
				) : null}
			</span>
		</button>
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
	children: ReactNode;
}) {
	const { t } = useTranslation();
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
		const expectedProp = embedded || transition === "handover" ? "opacity" : "transform";
		const onTransitionEnd = (event: TransitionEvent) => {
			if (event.target === card && event.propertyName === expectedProp) setSettledClosed(true);
		};
		card?.addEventListener("transitionend", onTransitionEnd);
		const fallbackTimer = window.setTimeout(() => setSettledClosed(true), INSPECTOR_SPRING_MS + 100);
		return () => {
			card?.removeEventListener("transitionend", onTransitionEnd);
			window.clearTimeout(fallbackTimer);
		};
	}, [animate, embedded, isOpen, settledClosed, transition]);

	const hidden = !isOpen && settledClosed;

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
				aria-label={t("quickDetails.aria")}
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

	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					aria-expanded={isOpen}
					aria-label={isOpen ? t("quickDetails.close") : t("quickDetails.open")}
					aria-pressed={isOpen}
					data-testid="quick-details-trigger"
					onClick={onToggle}
					size="icon-sm"
					style={noDragStyle}
					type="button"
					variant="quiet"
				>
					<Settings2 aria-hidden="true" className="size-icon-md" />
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">
				{isOpen ? t("quickDetails.close") : t("quickDetails.open")}
			</TooltipContent>
		</Tooltip>
	);
}

import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { CheckStateGlyph, type PRCheckState } from "@aoagents/product-ui";
import { ArrowRight, ArrowUpRight, Circle, CircleAlert, FileDiff, FileText, MessageSquare, type AppIcon } from "./app-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudPRAccess, useCloudPRDetails } from "../hooks/useCloudPRDetails";
import { usePRDetailsLoad } from "../hooks/usePRDetailsLoad";
import { usePRNoChecksClock } from "../hooks/usePRNoChecksClock";
import { prefetchPRReview } from "../hooks/usePRReview";
import { usePRStack } from "../hooks/usePRStack";
import { useSessionScmSummary, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import { flashChatMessage } from "../lib/chat-flash";
import { formatTimeCompact } from "../lib/format-time";
import { MainViewVisibleContext, useMainViewVisible } from "../lib/main-view-visibility";
import { prBrowserUrl, prCanMerge, prChecksUrl, prCommitCount, prDetailsStatus, prDetailsStatusMessage, prHasNoChecks, prMergeQueueEntry, prMergeRoute, prNounKeys, prReviewers, prSummaryBlockReason, samePRUrl, sessionPRDisplaySummaries, type PRDetailsStatus, type PRReviewer } from "../lib/pr-display";
import { stackBlocker, stackLayersToLand } from "../lib/pr-stack";
import { notePRTabSection, type PRTabSection } from "../lib/pr-tabs";
import { sessionUiKey } from "../lib/hosts";
import { useDiffViewOptions } from "../lib/diff-view-options";
import { cn } from "../lib/utils";
import { sessionWorkspaceReady, type WorkspaceSession } from "../types/workspace";
import { GitHubIcon } from "./GitHubIcon";
import { ChangeCountDescription } from "./ChangedFilesList";
import { blockReasonLabel, PRActionButton, PRMergeOutsideAO, PRStateMenu, stackBlockReasonLabel } from "./PRActions";
import { AppLink } from "./AppLink";
import { checkKeys, checkTone, listedChecks, PR_CHECKS_SHOWN, sortedChecks } from "./PRCardDetails";
import { Button } from "./ui/button";
import { PRAvatar, PRComments, prCommentCount, prShowsComment } from "./PRComments";
import { PRDescriptionBody } from "./PRDescriptionBody";
import { PRFiles } from "./PRFiles";
import type { FilesSource } from "../hooks/useSessionWorkspaceFiles";
import { prStateIcon } from "./PRPills";
import { PRStackSection, usePRStackSection } from "./PRStack";
import { ProductExternalLink } from "./ProductExternalLink";
import { TabCloseButton, TerminalTabFrame } from "./TerminalTabFrame";
import { Skeleton } from "./ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

/**
 * The session's PR with this URL, as the inspector's card shows it. An AO Cloud
 * session reads its PRs from the control plane, as the inspector does; without
 * that its tab would only have the session's bare PR facts.
 */
export function useSessionPR(session: WorkspaceSession | undefined, url: string, hostId?: string): SessionPRSummary | undefined {
	const query = useSessionScmSummary(session?.id, Boolean(session), session?.cloud?.orgId, session?.cloud ? session.autoInjectCI === true : false, hostId);
	if (!session || (session.cloud && query.isLoading)) return undefined;
	// The summary keeps its provider's spelling of the URL, which a tab opened
	// from elsewhere may not share (issues/N, a query or fragment).
	return sessionPRDisplaySummaries(session, query.data?.prs).find((pr) => samePRUrl(pr.url, url));
}

/** A PR's tab in the session's tab strip, beside its chat and files. */
export function PRTabChip({ active, hostId, onActivate, onClose, session, url }: {
	active: boolean;
	hostId?: string;
	onActivate: () => void;
	onClose: () => void;
	session?: WorkspaceSession;
	url: string;
}) {
	const { t } = useTranslation();
	const pr = useSessionPR(session, url, hostId);
	const state = prStateIcon[pr?.state ?? "open"];
	const name = pr ? `#${pr.number} ${pr.title}` : t("pr.tab.loading");
	return (
		<TerminalTabFrame
			action={<TabCloseButton label={t("files.closeTab", { name })} onClose={onClose} />}
			active={active}
			buttonProps={{
				"aria-label": name,
				"aria-selected": active,
				onClick: onActivate,
				role: "tab",
				tabIndex: active ? 0 : -1,
				title: name,
				type: "button",
			}}
			icon={<state.icon aria-hidden="true" className={cn("size-icon-md shrink-0", state.className)} />}
			label={name}
			onClose={onClose}
		/>
	);
}

// Underlined tabs: the word carries the state, and the line sits on the strip's rule.
const tabClass = "relative h-9 flex-none rounded-none border-0 px-0.5 py-0 text-control text-muted-foreground after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-full focus-visible:ring-2 focus-visible:ring-ring/60 data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:after:bg-foreground dark:data-[state=active]:border-transparent dark:data-[state=active]:bg-transparent";

const countClass = "rounded-full bg-muted px-1.5 text-caption font-medium tabular-nums text-muted-foreground";

// Marks are the PR card's glyphs: an outline in the state's colour, so the tab and
// the card say a state the same way.
const markClass = "size-icon-sm shrink-0";
const sideRowClass = "flex min-h-6 min-w-0 max-w-full items-center gap-2 text-control text-foreground";
const sideLinkClass = "min-w-0 truncate underline-offset-2 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

const reviewerMark: Record<PRReviewer["status"], { state?: PRCheckState; icon?: AppIcon; className?: string; label: "pr.review.approved" | "pr.review.changesRequested" | "pr.review.pending" | "pr.tab.reviewerCommented" }> = {
	approved: { state: "passed", label: "pr.review.approved" },
	// Changes requested reads as a diff to make, not a failure.
	changes_requested: { icon: FileDiff, className: "text-error", label: "pr.review.changesRequested" },
	commented: { className: "text-passive", label: "pr.tab.reviewerCommented" },
	pending: { state: "pending", className: "text-warning", label: "pr.review.pending" },
};

/** What blocks the merge takes the mark its row has on the PR card; a reason with no row there keeps the alert. */
const blockMark: Partial<Record<NonNullable<ReturnType<typeof prSummaryBlockReason>>, { state?: PRCheckState; icon?: AppIcon; className?: string }>> = {
	review: { state: "pending", className: "text-status-in-review" },
	changes: { icon: FileDiff, className: "text-error" },
	checks: { state: "failed" },
	checking: { state: "running" },
	cancelled: { state: "skipped" },
};

/** A mark of the side column: the card's glyph for a state, a hollow ring where there is none. */
function SideMark({ className, icon: Icon, state }: { className?: string; icon?: AppIcon; state?: PRCheckState }) {
	if (Icon) return <Icon aria-hidden="true" className={cn(markClass, className)} />;
	return state
		? <CheckStateGlyph className={className} size="sm" state={state} />
		: <Circle aria-hidden="true" className={cn(markClass, className)} />;
}

const failedChecks = (checks: SessionPRSummary["ci"]["checks"] = []) => checks.filter((check) => checkTone[check.status].key === "failed").length;

type CheckCounts = { failed: number; passed: number; running: number };

const checkSegments: { key: keyof CheckCounts; className: string }[] = [
	{ key: "passed", className: "bg-success" },
	{ key: "failed", className: "bg-error" },
	{ key: "running", className: "bg-status-working" },
];

function ChecksProgress({ counts }: { counts: CheckCounts }) {
	const { t } = useTranslation();
	const total = counts.passed + counts.failed + counts.running;
	const words = (["failed", "running", "passed"] as const)
		.filter((key) => counts[key] > 0)
		.map((key) => t(`pr.checks.count.${key}`, { count: counts[key] }));
	return (
		<div className="flex min-w-0 flex-1 flex-col gap-1.5 @3xl:w-full" data-testid="pr-tab-checks-progress">
			<div
				aria-label={t("pr.tab.checks")}
				aria-valuemax={total}
				aria-valuemin={0}
				aria-valuenow={counts.passed}
				aria-valuetext={t("pr.tab.checksPassed", { passed: counts.passed, total })}
				className="mt-2.5 flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted @3xl:mt-0"
				role="progressbar"
			>
				{checkSegments.map(({ key, className }) => counts[key] > 0 ? (
					<span className={cn("h-full", className)} data-segment={key} key={key} style={{ flexGrow: counts[key], flexBasis: 0 }} />
				) : null)}
			</div>
			<span className="text-xs text-muted-foreground tabular-nums">{words.join(" · ")}</span>
		</div>
	);
}

/** A group of the side column: a quiet label, and its items under it (beside it when narrow). */
function SideGroup({ children, label, note }: { children: React.ReactNode; label?: string; note?: { label: string; text: string } }) {
	return (
		<div className="flex min-w-0 items-start gap-x-3 gap-y-1.5 border-t border-border px-3.5 py-2 first:border-t-0 @3xl:flex-col @3xl:px-0 @3xl:py-3 @3xl:first:pt-0">
			{label ? (
				<h3 className="m-0 w-20 shrink-0 text-control leading-6 font-normal text-muted-foreground @3xl:w-auto">
					{label}
					{note ? <span aria-label={note.label} className="ml-1.5 tabular-nums text-passive" role="img" title={note.label}>{note.text}</span> : null}
				</h3>
			) : null}
			{children}
		</div>
	);
}

const sideListClass = "m-0 flex min-w-0 list-none flex-wrap gap-x-4 p-0 @3xl:w-full @3xl:flex-col @3xl:flex-nowrap";
const SideEmpty = ({ children }: { children: string }) => <span className="min-h-6 text-control leading-6 text-passive">{children}</span>;
const SideLoading = () => <Skeleton aria-hidden="true" className="my-1 h-4 w-32 max-w-full" data-testid="pr-tab-side-loading" />;

/**
 * What the PR waits on at a glance: who reviews it, each check by name, and
 * whether it can merge. Marks are one size and column, an avatar sits level
 * with its mark, and only a real result is filled in, so the eye lands on what
 * was decided. Nothing to report is plain text, a fact still being read is a
 * shape, and merge state stays away until there is one. It is the right
 * column of a wide tab, and a stacked block under the title of a narrow one
 * (with the inspector open beside it).
 */
/**
 * The tab's merge control. A local PR merges from its action button. An AO
 * Cloud PR follows the inspector card: one GitHub or a maintainer must merge
 * says so, and the button shows only where the person may write to the PR
 * (pull-request-actions, not a guest, who asks the owner from the card).
 */
function PRTabMergeAction({ access, hostId, pr, session }: { access: { writes: boolean }; hostId?: string; pr: SessionPRSummary; session: WorkspaceSession }) {
	const canMerge = prCanMerge(pr, { noChecks: prHasNoChecks(pr) }) && Boolean(pr.url && pr.headSha);
	if (session.cloud) {
		const route = prMergeRoute(pr);
		if (route === "maintainer" && pr.state === "open") return <div className="max-w-full shrink-0"><PRMergeOutsideAO pr={pr} route="maintainer" /></div>;
		if (route === "github" && canMerge) return <div className="max-w-full shrink-0"><PRMergeOutsideAO pr={pr} route="github" /></div>;
		if (!access.writes) return null;
	}
	return (
		<div className="max-w-full shrink-0">
			<PRActionButton canMerge={canMerge} cloud={session.cloud} hostId={hostId} pr={pr} sessionId={session.id} />
		</div>
	);
}

function PRTabSide({ detailsFailed, detailsUnsupported, hostId, pr, session, sidebar = false }: { detailsFailed: boolean; detailsUnsupported: boolean; hostId?: string; pr: SessionPRSummary; session: WorkspaceSession; sidebar?: boolean }) {
	const { t } = useTranslation();
	const stackRead = usePRStack(pr, hostId, !session.cloud).data;
	const stack = session.cloud ? undefined : stackRead;
	const stackSection = usePRStackSection(pr, session, stack);
	const loaded = Boolean(pr.detailsObservedAt);
	const failed = session.cloud && detailsFailed;
	const missing = pr.unavailableSections ?? [];
	const reviewersUnavailable = failed || missing.includes("reviews") || missing.includes("requestedReviewers");
	const checksUnavailable = failed || missing.includes("checks");
	// Details that are not coming say so; only a read still on its way is a shape.
	const detailsStatus = prDetailsStatus(pr, { failed: detailsFailed, unsupported: detailsUnsupported });
	const notLoaded = (status: PRDetailsStatus | undefined) =>
		status === "pending" || status === undefined ? <SideLoading /> : <SideEmpty>{t(prDetailsStatusMessage[status])}</SideEmpty>;
	const reviewers = prReviewers(pr);
	const listed = listedChecks(pr);
	const checks = sortedChecks(listed.checks);
	// Checks that were skipped have no say, so they don't count against the total.
	const decidingChecks = checks.filter((check) => checkTone[check.status].key !== "skipped");
	const countOf = (key: keyof CheckCounts) => decidingChecks.filter((check) => checkTone[check.status].key === key).length;
	const checkCounts: CheckCounts = { failed: countOf("failed"), passed: countOf("passed"), running: countOf("running") };
	const passedChecks = checkCounts.passed;
	const complete = listed.complete && !checksUnavailable;
	const showBar = complete && decidingChecks.length > 0;
	const visibleChecks = complete ? checks.filter((check) => checkTone[check.status].key === "failed" || check.status === "cancelled") : checks;
	const checksUrl = prChecksUrl(pr);
	const namedChecks = checksUrl ? visibleChecks.slice(0, PR_CHECKS_SHOWN) : visibleChecks;
	const unnamedChecks = visibleChecks.length - namedChecks.length;
	const namedKeys = checkKeys(namedChecks);
	// Failures alone can't say how many passed.
	const checksNote = showBar ? {
		label: t("pr.tab.checksPassed", { passed: passedChecks, total: decidingChecks.length }),
		text: `${passedChecks}/${decidingChecks.length}`,
	} : undefined;
	const landing = stackLayersToLand(stack?.stack, pr.number);
	const lowerBlock = landing ? stackBlocker(landing, pr.number) : undefined;
	const blockReason = prSummaryBlockReason(pr);
	const merge: { state?: PRCheckState; icon?: AppIcon; className?: string; label: string } | undefined = pr.state !== "open" && pr.state !== "draft" ? undefined
		// Queued is on its way to merging, not blocked, whatever the provider says of a direct merge.
		: prMergeQueueEntry(pr) ? { state: "pending", label: t("pr.queue.card") }
		: pr.mergeability.state === "conflicting" ? { state: "failed", label: t("pr.card.mergeConflict") }
			: pr.state === "draft" || pr.mergeability.state === "unknown" ? undefined
				: lowerBlock ? { ...(lowerBlock.reason === "rebase" ? undefined : blockMark[lowerBlock.reason]), label: t("pr.stack.blocked", { number: lowerBlock.number, reason: t(stackBlockReasonLabel[lowerBlock.reason]) }) }
					// Ready, but only a maintainer can merge it: no pass mark, and not "Ready to merge".
					: prCanMerge(pr, { noChecks: prHasNoChecks(pr) }) ? (prMergeRoute(pr) === "maintainer" ? { label: t("pr.card.readyForMaintainer") } : { state: "passed", label: t("pr.card.readyToMerge") })
						: { ...(blockReason ? blockMark[blockReason] : undefined), label: blockReason === "checks" && failedChecks(checks) > 0 ? t("pr.blocker.checksFailing", { count: failedChecks(checks) }) : t(blockReason ? blockReasonLabel[blockReason] : "pr.card.mergeBlocked") };
	if (reviewersUnavailable && checksUnavailable && !reviewers.length && !checks.length && !merge) return null;
	const stackGroup = stackSection ? (
		<SideGroup label={stackSection.label}>
			<PRStackSection hostId={hostId} pr={pr} section={stackSection} session={session} />
		</SideGroup>
	) : null;
	return (
		// Full-height so the inner column can stick while the description scrolls.
		<aside aria-label={t("pr.tab.status")} className={cn("mb-3 min-w-0 rounded-(--radius-control) bg-card py-1 @3xl:absolute @3xl:inset-y-0 @3xl:mb-0 @3xl:w-[220px] @3xl:rounded-none @3xl:bg-transparent @3xl:pb-0", sidebar ? "@3xl:right-4 @3xl:pt-4" : "@3xl:right-6 @3xl:pt-6")} data-testid="pr-tab-side">
			<div className={cn("flex min-w-0 flex-col @3xl:sticky", sidebar ? "@3xl:top-4" : "@3xl:top-6")}>
				{stack?.stack ? stackGroup : null}
				{reviewersUnavailable && !reviewers.length ? null : <SideGroup label={t("pr.tab.reviewers")}>
					{reviewers.length > 0 ? (
						<ul aria-label={t("pr.tab.reviewers")} className={sideListClass}>
							{reviewers.map((reviewer) => {
								const mark = reviewerMark[reviewer.status];
								return (
									<li className={sideRowClass} key={reviewer.login} title={t(mark.label)}>
										<SideMark className={mark.className} icon={mark.icon} state={mark.state} />
										<PRAvatar bot={reviewer.bot} name={reviewer.login} size="sm" />
										<span className="min-w-0 truncate">{reviewer.login}</span>
										<span className="sr-only">{t(mark.label)}</span>
									</li>
								);
							})}
						</ul>
					) : loaded ? <SideEmpty>{t("pr.tab.noReviewers")}</SideEmpty> : notLoaded(detailsStatus)}
				</SideGroup>}
				{checksUnavailable && !checks.length ? null : <SideGroup label={t("pr.tab.checks")} note={checksNote}>
					{checks.length > 0 ? (
						<div className="flex min-w-0 flex-1 flex-col gap-1.5 @3xl:w-full">
							{showBar ? <ChecksProgress counts={checkCounts} /> : null}
							{complete && !showBar ? <SideEmpty>{t("pr.checks.count.skipped", { count: checks.length })}</SideEmpty> : null}
							{namedChecks.length > 0 ? (
								<ul aria-label={t(checksUnavailable ? "pr.tab.checks" : "pr.checks.group.failed")} className={sideListClass}>
									{namedChecks.map((check, index) => {
										const tone = checkTone[check.status];
										return (
											<li className={sideRowClass} key={namedKeys[index]}>
												<CheckStateGlyph size="sm" state={tone.key} />
												{check.url ? <AppLink className={sideLinkClass} href={check.url} noHoverPreview rel="noopener noreferrer" target="_blank">{check.name}</AppLink> : <span className="min-w-0 truncate">{check.name}</span>}
												<span className="sr-only">{t(`pr.checks.status.${tone.key}`)}</span>
											</li>
										);
									})}
									{checksUrl && unnamedChecks > 0 ? (
										<li className={cn(sideRowClass, "pl-6 text-muted-foreground")}>
											<ProductExternalLink className={sideLinkClass} href={checksUrl}>{t("pr.checks.more", { count: unnamedChecks })}</ProductExternalLink>
										</li>
									) : null}
								</ul>
							) : null}
							{listed.complete ? null : <span className="text-xs text-passive" data-testid="pr-tab-checks-failing-only">{t("pr.checks.failingOnly")}</span>}
						</div>
					) : loaded ? <SideEmpty>{t("pr.tab.noChecks")}</SideEmpty> : notLoaded(detailsStatus)}
				</SideGroup>}
				{merge ? (
					<SideGroup>
						<span className={sideRowClass}>
							{merge.state || merge.icon ? <SideMark className={merge.className} icon={merge.icon} state={merge.state} /> : <CircleAlert aria-hidden="true" className={cn(markClass, "text-warning")} />}
							<span className="min-w-0 truncate" title={merge.label}>{merge.label}</span>
						</span>
					</SideGroup>
				) : null}
				{stack?.stack ? null : stackGroup}
			</div>
		</aside>
	);
}

/** Who opened the PR: the person when AO's GitHub App opened it for them, otherwise its author. */
function PRAuthor({ pr }: { pr: SessionPRSummary }) {
	const { t } = useTranslation();
	const opener = pr.openedBy;
	const login = opener?.githubLogin?.replace(/^@/, "").trim() || opener?.name.trim() || pr.author.replace(/^@/, "");
	if (!login) return null;
	const person = <><PRAvatar name={login} size="lg" /><span className="truncate text-foreground">{login}</span></>;
	return (
		<span className="inline-flex min-w-0 items-center gap-2">
			{pr.provider === "github" && /^[\w-]+$/.test(login) ? (
				<ProductExternalLink className="inline-flex min-w-0 items-center gap-2 underline-offset-2 hover:underline" href={`https://github.com/${encodeURIComponent(login)}`}>{person}</ProductExternalLink>
			) : person}
			{opener ? <span className="shrink-0 text-passive">{t("pr.openedVia")}</span> : null}
		</span>
	);
}

/**
 * Reads the PR's Files tab while the PR is on screen, so picking the tab shows
 * its diff at once instead of starting the reads then. The reads are the tab's
 * own, under its keys and with its whitespace option; a moved head reads anew.
 */
function usePrefetchPRFiles({ enabled, hostId, pr, sessionId }: { enabled: boolean; hostId?: string; pr: SessionPRSummary | undefined; sessionId: string }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const viewOptions = useDiffViewOptions();
	const ignoreWhitespace = viewOptions.ignoreWhitespace;
	const errorMessage = t("files.error.loadWorkspace");
	const headSha = pr?.headSha;
	const number = pr?.number;
	const sourceBranch = pr?.sourceBranch;
	const url = pr?.url;
	useEffect(() => {
		if (!enabled || number === undefined || !url) return;
		void prefetchPRReview(queryClient, { errorMessage, hostId, ignoreWhitespace, pr: { headSha: headSha ?? "", number, sourceBranch: sourceBranch ?? "", url }, sessionId }).catch(() => {});
	}, [enabled, errorMessage, headSha, hostId, ignoreWhitespace, number, queryClient, sessionId, sourceBranch, url]);
}

function CloudDetailsNotice({ read, pr }: { read: ReturnType<typeof useCloudPRDetails>; pr: SessionPRSummary }) {
	const { t, i18n } = useTranslation();
	const labels = new Map([
		["reviews", t("inspector.reviewTab")], ["threads", t("pr.details.threads")], ["conversation", t("pr.tab.comments")],
		["checks", t("pr.tab.checks")], ["requestedReviewers", t("pr.tab.reviewers")], ["labels", t("pr.labels")], ["commits", t("files.commits")],
	]);
	const sections = (pr.unavailableSections ?? []).flatMap((key) => labels.get(key) ?? []);
	const message = read.githubLimited ? t("pr.details.githubLimit")
		: sections.length ? t("pr.details.partial", { sections: new Intl.ListFormat(i18n.language).format(sections) })
			: t("pr.description.unavailable");
	const time = read.retryAt && read.retryAt > Date.now() ? new Date(read.retryAt).toLocaleTimeString(i18n.language) : undefined;
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-3 text-control text-muted-foreground" role="alert">
			<span>{message}{time ? ` ${t("pr.details.retryAfter", { time })}` : null}</span>
			<Button loading={read.retrying} loadingLabel={t("chat.startup.retrying")} onClick={read.retry} size="sm" variant="secondary">{t("inspector.review.retry")}</Button>
			<ProductExternalLink className="underline underline-offset-2" href={prBrowserUrl(pr)}>{t("pr.comments.openOnProvider")}</ProductExternalLink>
		</div>
	);
}

const numberFormat = new Intl.NumberFormat();

const consumedFocusRequests = new WeakSet<{ section: PRTabSection; key: number }>();
// Outlives the pane, which remounts when the reader comes back to its tab.
const settledCommentRequests = new WeakSet<{ section: PRTabSection; key: number }>();
const COMMENT_JUMP_GAP = 12;

/**
 * A PR in its own tab, beside the chat: its state (changed from the pill), title
 * and who opened it on top, then its description, its conversation and its
 * changed files as tabs, the things the sidebar's card only previews, with its
 * reviewers, checks, stack and merge state in a column beside the first two.
 * The tabs stay mounted so a half-written comment survives a look at the
 * description; the files load the first time they are shown. Merge is here so
 * the tab works with the sidebar closed; labels and the branch's work stay on
 * the card.
 */
export function PRTabPane({ active = true, hostId, onViewInDiff, request, session, url, variant = "tab" }: {
	/** Whether this PR is the tab on screen; others stay mounted behind it. */
	active?: boolean;
	hostId?: string;
	/** Opens a file's diff at a line, for a review thread's "View in diff". */
	onViewInDiff?: (target: { line?: number; path: string; threadId?: string; source?: FilesSource }) => void;
	/** The part the card asked to show, and the anchor of the comment a link names; a new key asks again. */
	request?: { section: PRTabSection; key: number; comment?: string };
	session: WorkspaceSession;
	url: string;
	/**
	 * Where the PR shows: its own tab beside the chat, or the right sidebar's PR
	 * tab. The sidebar is narrower, so it sits closer to the edges with a smaller
	 * title; it still takes the side column once the sidebar is wide.
	 */
	variant?: "tab" | "sidebar";
}) {
	const { t } = useTranslation();
	const sidebar = variant === "sidebar";
	useTelemetrySurface("pr_tab", active);
	const listed = useSessionPR(session, url, hostId);
	// An AO Cloud PR's details come from the control plane, a local one's from the daemon.
	const access = useCloudPRAccess(session);
	const detailsUnsupported = access.unsupported;
	const cloudDetails = useCloudPRDetails(session.cloud ? listed : undefined, session);
	const pr = session.cloud ? cloudDetails.pr ?? listed : listed;
	const localDetailsFailed = usePRDetailsLoad(pr, session.id, hostId, !session.cloud);
	const detailsFailed = session.cloud ? cloudDetails.failed || access.failed : localDetailsFailed;
	usePRNoChecksClock([pr?.unavailableSections?.includes("checks") ? undefined : pr]);
	const [section, setSection] = useState<PRTabSection>(request?.section ?? "summary");
	const scrollerRef = useRef<HTMLDivElement>(null);
	const stripRef = useRef<HTMLDivElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const requestKey = request?.key;
	const requestSection = request?.section;
	const focusOpenRef = useRef<{ from: Element | null } | null>(null);
	const lastHandledRequestKeyRef = useRef<typeof requestKey>(undefined);
	useEffect(() => {
		if (!request || !requestSection) return;
		if (lastHandledRequestKeyRef.current === requestKey) return;
		lastHandledRequestKeyRef.current = requestKey;
		setSection(requestSection);
		if (scrollerRef.current && !request.comment) scrollerRef.current.scrollTop = 0;
		if (!sidebar && !consumedFocusRequests.has(request)) {
			consumedFocusRequests.add(request);
			focusOpenRef.current = { from: document.activeElement };
		}
	}, [request, requestKey, requestSection, sidebar]);
	const ready = Boolean(pr);
	useEffect(() => {
		if (!focusOpenRef.current || !active || !ready) return;
		const frame = requestAnimationFrame(() => {
			const open = focusOpenRef.current;
			const scroller = scrollerRef.current;
			if (!open || !scroller) return;
			focusOpenRef.current = null;
			const current = document.activeElement;
			const movedOn = current !== null && current !== document.body && current !== open.from && !current.closest("[inert]");
			if (movedOn || scroller.contains(current)) return;
			scroller.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	}, [active, ready, requestKey]);
	// The part on screen is what a tab dragged to the other side opens on.
	const uiKey = sessionUiKey(session.id, hostId);
	useEffect(() => {
		notePRTabSection(uiKey, variant, url, section);
	}, [section, uiKey, url, variant]);
	// A Cloud session's files are read elsewhere, so its PR has no Files tab.
	const hasFiles = !session.cloud;
	const shownSection: PRTabSection = !hasFiles && section === "files" ? "summary" : section;
	const filesShown = shownSection === "files";
	const onScreen = useMainViewVisible() && (sidebar || active);
	const [filesOpened, setFilesOpened] = useState(filesShown);
	useEffect(() => {
		if (filesShown) setFilesOpened(true);
	}, [filesShown]);
	usePrefetchPRFiles({ enabled: active && hasFiles && sessionWorkspaceReady(session), hostId, pr, sessionId: session.id });
	// The tabs stick over the body as it scrolls. In a translucent window the
	// pane's background is clear, so the body would show through them: it is
	// clipped at the tabs' lower edge instead, which holds in every theme.
	useEffect(() => {
		const scroller = scrollerRef.current;
		const strip = stripRef.current;
		const body = bodyRef.current;
		if (!ready || !scroller || !strip || !body) return;
		const clip = () => {
			const under = strip.getBoundingClientRect().bottom - body.getBoundingClientRect().top;
			body.style.clipPath = under > 0 ? `inset(${under}px -4px 0)` : "";
			// The files scroll inside a box that fills the pane under the stuck tabs.
			scroller.style.setProperty("--pr-files-height", `${Math.max(0, scroller.clientHeight - strip.offsetHeight)}px`);
		};
		clip();
		scroller.addEventListener("scroll", clip, { passive: true });
		const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(clip);
		resize?.observe(scroller);
		resize?.observe(strip);
		resize?.observe(body);
		return () => {
			scroller.removeEventListener("scroll", clip);
			resize?.disconnect();
		};
	}, [ready]);
	// Where the pane has scrolled the header away and the tabs stick at its top.
	const stuckAt = (scroller: HTMLElement, body: HTMLElement) =>
		scroller.scrollTop + body.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (stripRef.current?.offsetHeight ?? 0);
	// Past the top, the tabs are stuck under the window's edge: the other tab starts at its own top.
	const show = (next: string) => {
		setSection(next as PRTabSection);
		const scroller = scrollerRef.current;
		const body = bodyRef.current;
		if (!scroller || !body) return;
		scroller.scrollTop = Math.min(scroller.scrollTop, stuckAt(scroller, body));
	};
	const linkedAnchor = request?.comment;
	const linkedFound = Boolean(pr && linkedAnchor && prShowsComment(pr, linkedAnchor));
	const linkedMissing = Boolean(pr && linkedAnchor && !linkedFound && prDetailsStatus(pr, { failed: detailsFailed, unsupported: detailsUnsupported }) !== "pending");
	const waitsForComment = Boolean(request && linkedAnchor && onScreen && ready && shownSection === "comments");
	useLayoutEffect(() => {
		const scroller = scrollerRef.current;
		if (!waitsForComment || !request || !scroller || settledCommentRequests.has(request)) return;
		const settle = () => settledCommentRequests.add(request);
		// Runs once the pane has a size, after the router restores its old scroll position.
		const jump = new ResizeObserver(() => {
			const target = scroller.querySelector<HTMLElement>(`[data-pr-comment="${linkedAnchor}"]`);
			if (!target || scroller.clientHeight === 0) return;
			jump.disconnect();
			if (settledCommentRequests.has(request)) return;
			scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (stripRef.current?.offsetHeight ?? 0) - COMMENT_JUMP_GAP;
			if (!linkedFound) return;
			settle();
			flashChatMessage(target);
		});
		if (linkedFound || linkedMissing) jump.observe(scroller);
		// A comment that arrives later still gets its jump, unless the reader has moved on.
		const moves = ["wheel", "pointerdown", "keydown"] as const;
		for (const move of moves) scroller.addEventListener(move, settle, { passive: true });
		return () => {
			jump.disconnect();
			for (const move of moves) scroller.removeEventListener(move, settle);
		};
	}, [linkedAnchor, linkedFound, linkedMissing, request, waitsForComment]);
	// The files scroll in their own box, which would scroll before the pane
	// does. Scrolling down tucks the header away first, as a page would, and
	// only then reaches the diff; scrolling up at its top brings the header back.
	useEffect(() => {
		const scroller = scrollerRef.current;
		const body = bodyRef.current;
		if (!ready || !filesShown || !scroller || !body) return;
		const onWheel = (event: WheelEvent) => {
			if (event.deltaY <= 0 || event.ctrlKey) return;
			const stop = stuckAt(scroller, body);
			if (scroller.scrollTop >= stop - 0.5) return;
			event.preventDefault();
			scroller.scrollTop = Math.min(stop, scroller.scrollTop + event.deltaY);
		};
		body.addEventListener("wheel", onWheel, { passive: false });
		return () => body.removeEventListener("wheel", onWheel);
	// eslint-disable-next-line react-hooks/exhaustive-deps -- stuckAt reads refs only.
	}, [filesShown, ready]);

	if (!pr) {
		return (
			<section className="flex h-full min-h-0 items-center justify-center bg-background" data-testid="pr-tab-pane">
				<p className="m-0 text-sm text-passive">{t("pr.tab.loading")}</p>
			</section>
		);
	}
	// A Cloud thread opens on the PR's own diff, which a clean worktree would not show.
	const prSource: FilesSource = { kind: "snapshot", view: { prNumber: pr.number, sourceUrl: pr.url, expectedTipSha: pr.headSha || undefined }, label: `PR #${pr.number}` };
	const viewInDiff = session.cloud && onViewInDiff ? (target: { line?: number; path: string; threadId?: string }) => onViewInDiff({ ...target, source: prSource }) : onViewInDiff;
	const missing = pr.unavailableSections ?? [];
	const showNotice = cloudDetails.failed || missing.length > 0;
	const commentsIncomplete = cloudDetails.failed || missing.some((key) => key === "threads" || key === "reviews" || key === "conversation");
	const comments = commentsIncomplete ? 0 : prCommentCount(pr);
	// The PR's own commits as the provider counts them, once its details are read.
	const commitCount = prCommitCount(pr);

	return (
		<section aria-label={t("pr.tab.label", { number: pr.number })} className="@container h-full min-h-0 bg-background" data-telemetry-surface="pr_tab" data-testid="pr-tab-pane">
			<div className={cn("h-full overflow-y-auto", !sidebar && "pr-tab-scroll")} data-testid="pr-tab-scroll" ref={scrollerRef} tabIndex={-1}>
				<Tabs className={cn("relative mx-auto w-full max-w-[1080px] min-w-0", shownSection === "summary" ? "flex min-h-full flex-col" : null, sidebar ? "px-4" : "px-6", filesShown ? null : sidebar ? "@3xl:pr-[calc(1rem+252px)]" : "@3xl:pr-[calc(1.5rem+252px)]")} onValueChange={show} value={shownSection}>
					<header className={cn("flex min-w-0 flex-col gap-2.5 pb-3", sidebar ? "pt-4" : "pt-6")}>
						<div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
							<PRStateMenu cloud={session.cloud} hostId={hostId} pr={pr} readOnly={!access.writes} sessionId={session.id} />
							<span className="min-w-0 truncate text-control text-muted-foreground">{pr.repo.split("/").pop()} #{pr.number}</span>
							{showNotice ? null : <Button asChild className="ml-auto shrink-0" size="sm" variant="secondary">
								<ProductExternalLink ariaLabel={t("pr.comments.openOnProvider")} href={prBrowserUrl(pr)}>
									{pr.provider === "github" ? <GitHubIcon className="size-icon-sm" /> : <ArrowUpRight aria-hidden="true" className="size-icon-sm" />}
									<span className="hidden @md:inline">{t("pr.comments.openOnProvider")}</span>
								</ProductExternalLink>
							</Button>}
						</div>
						<div className="flex min-w-0 flex-col items-start gap-2.5 @xl:flex-row @xl:gap-4">
							<h2 className={cn("m-0 min-w-0 flex-1 font-semibold leading-tight text-foreground [overflow-wrap:anywhere]", sidebar ? "text-heading-sm" : "text-heading")}>{pr.title}</h2>
							{!showNotice && (pr.state === "open" || pr.state === "draft") ? (
								<PRTabMergeAction access={access} hostId={hostId} pr={pr} session={session} />
							) : null}
						</div>
						<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-control text-muted-foreground">
							<PRAuthor pr={pr} />
							{pr.createdAt ? <span className="shrink-0" title={pr.createdAt}>{formatTimeCompact(pr.createdAt, { longUnits: true })}</span> : null}
							{pr.sourceBranch ? (
								<span className="inline-flex min-w-0 items-center gap-2">
									<span aria-hidden="true" className="text-passive">·</span>
									<span className="min-w-0 truncate">{pr.sourceBranch}</span>
									{pr.targetBranch ? <><ArrowRight aria-hidden="true" className="size-icon-sm shrink-0" /><span className="min-w-0 truncate">{pr.targetBranch}</span></> : null}
								</span>
							) : null}
							{commitCount ? (
								<span className="inline-flex shrink-0 items-center gap-2" data-testid="pr-tab-commit-count">
									<span aria-hidden="true" className="text-passive">·</span>
									<span className="tabular-nums">{`${commitCount} ${t(prNounKeys.commit, { count: commitCount })}`}</span>
								</span>
							) : null}
							{pr.additions > 0 || pr.deletions > 0 ? (
								<span className="inline-flex shrink-0 items-center gap-2" data-testid="pr-tab-diff-stats">
									<span aria-hidden="true" className="text-passive">·</span>
									<span className="inline-flex items-center gap-1 font-mono tabular-nums">
										{pr.additions > 0 ? <span aria-hidden="true" className="text-success">+{numberFormat.format(pr.additions)}</span> : null}
										{pr.deletions > 0 ? <span aria-hidden="true" className="text-error">−{numberFormat.format(pr.deletions)}</span> : null}
										<ChangeCountDescription additions={pr.additions} deletions={pr.deletions} />
									</span>
								</span>
							) : null}
						</div>
					</header>
					{/* The files take the whole width, as a provider's Files tab does. */}
					{filesShown ? null : <PRTabSide detailsFailed={detailsFailed} detailsUnsupported={detailsUnsupported} hostId={hostId} pr={pr} session={session} sidebar={sidebar} />}
					<div className="sticky top-0 z-10 border-b border-border bg-background" ref={stripRef}>
						<TabsList aria-label={t("pr.tab.label", { number: pr.number })} className="flex h-auto w-full justify-start gap-5 rounded-none bg-transparent p-0">
							<TabsTrigger className={tabClass} value="summary">
								<FileText aria-hidden="true" className="size-icon-sm" />
								{t("pr.tab.summary")}
							</TabsTrigger>
							<TabsTrigger className={tabClass} value="comments">
								<MessageSquare aria-hidden="true" className="size-icon-sm" />
								{t("pr.tab.comments")}
								{comments > 0 ? <span className={countClass}>{comments}</span> : null}
							</TabsTrigger>
							{hasFiles ? (
								<TabsTrigger className={tabClass} value="files">
									<FileDiff aria-hidden="true" className="size-icon-sm" />
									{t("pr.tab.files")}
									{pr.changedFiles > 0 ? <span className={countClass}>{pr.changedFiles}</span> : null}
								</TabsTrigger>
							) : null}
						</TabsList>
					</div>
					<div className={cn("min-w-0", shownSection === "summary" ? "flex flex-1 flex-col" : null, filesShown ? null : sidebar ? "py-4" : "py-5")} ref={bodyRef}>
						{showNotice ? <CloudDetailsNotice pr={pr} read={cloudDetails} /> : null}
						<TabsContent className="flex min-w-0 flex-1 flex-col data-[state=inactive]:hidden" forceMount value="summary">
							<MainViewVisibleContext.Provider value={onScreen && shownSection === "summary"}>
								{cloudDetails.failed ? null : <PRDescriptionBody detailsFailed={detailsFailed} detailsUnsupported={detailsUnsupported} pr={pr} />}
							</MainViewVisibleContext.Provider>
						</TabsContent>
						<TabsContent className="min-w-0 data-[state=inactive]:hidden" forceMount value="comments">
							<MainViewVisibleContext.Provider value={onScreen && shownSection === "comments"}>
								<PRComments incomplete={commentsIncomplete} detailsFailed={detailsFailed} detailsUnsupported={detailsUnsupported} hostId={hostId} linked={request && linkedAnchor ? { anchor: linkedAnchor, key: request.key } : undefined} onViewInDiff={viewInDiff} pr={pr} session={session} />
							</MainViewVisibleContext.Provider>
						</TabsContent>
						{hasFiles ? (
							<TabsContent className="flex h-(--pr-files-height) min-h-0 min-w-0 flex-col data-[state=inactive]:hidden" forceMount value="files">
								{filesOpened ? <PRFiles hostId={hostId} pr={pr} session={session} /> : null}
							</TabsContent>
						) : null}
					</div>
				</Tabs>
			</div>
		</section>
	);
}

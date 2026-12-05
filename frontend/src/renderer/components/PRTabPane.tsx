import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { CheckStateGlyph, type PRCheckState } from "@aoagents/product-ui";
import { ArrowRight, ArrowUpRight, Circle, CircleAlert, FileDiff, FileText, MessageSquare, type LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudPRDetails } from "../hooks/useCloudPRView";
import { usePRDetailsLoad } from "../hooks/usePRDetailsLoad";
import { usePRNoChecksClock } from "../hooks/usePRNoChecksClock";
import { usePRStack } from "../hooks/usePRStack";
import { useSessionScmSummary, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import { formatTimeCompact } from "../lib/format-time";
import { prBrowserUrl, prCanMerge, prCommitCount, prDetailsStatus, prDetailsStatusMessage, prHasNoChecks, prMergeQueueEntry, prMergeRoute, prNounKeys, prReviewers, prSummaryBlockReason, samePRUrl, sessionPRDisplaySummaries, type PRDetailsStatus, type PRReviewer } from "../lib/pr-display";
import { stackBlocker, stackLayersToLand } from "../lib/pr-stack";
import type { PRTabSection } from "../lib/pr-tabs";
import { cn } from "../lib/utils";
import type { WorkspaceSession } from "../types/workspace";
import { GitHubIcon } from "./GitHubIcon";
import { blockReasonLabel, CloudPRActionButton, PRActionButton, PRStateMenu, stackBlockReasonLabel } from "./PRActions";
import { AppLink } from "./AppLink";
import { checkKeys, checkTone, listedChecks, sortedChecks } from "./PRCardDetails";
import { PRAvatar, PRComments, prCommentCount } from "./PRComments";
import { PRDescriptionBody } from "./PRDescriptionBody";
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
	return useSessionPRRead(session, url, hostId).pr;
}

/**
 * The session's PR with this URL, and whether its summary read has settled:
 * answered, failed, or unable to start (a Cloud read with no control plane
 * URL). A Cloud row that is still the session's own facts once it settled
 * will not be filled in by this read, so it isn't shown as loading.
 */
function useSessionPRRead(session: WorkspaceSession | undefined, url: string, hostId?: string): { pr?: SessionPRSummary; readSettled: boolean } {
	const query = useSessionScmSummary(session?.id, Boolean(session), session?.cloud?.orgId, session?.cloud ? session.autoInjectCI === true : false, hostId);
	const readSettled = query.fetchStatus === "idle";
	if (!session) return { readSettled };
	// The summary keeps its provider's spelling of the URL, which a tab opened
	// from elsewhere may not share (issues/N, a query or fragment).
	return { pr: sessionPRDisplaySummaries(session, query.data?.prs).find((pr) => samePRUrl(pr.url, url)), readSettled };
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
			icon={<state.icon aria-hidden="true" className={cn("size-icon-base shrink-0", state.className)} />}
			label={name}
			onClose={onClose}
		/>
	);
}

// Underlined tabs: the word carries the state, and the line sits on the strip's rule.
const tabClass = "relative h-9 flex-none rounded-none border-0 px-0.5 py-0 text-control text-muted-foreground after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-full focus-visible:ring-2 focus-visible:ring-ring/60 data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:after:bg-foreground dark:data-[state=active]:border-transparent dark:data-[state=active]:bg-transparent";

// Marks are the PR card's glyphs: an outline in the state's colour, so the tab and
// the card say a state the same way.
const markClass = "size-icon-sm shrink-0";
const sideRowClass = "flex min-h-6 min-w-0 max-w-full items-center gap-2 text-control text-foreground";
const sideLinkClass = "min-w-0 truncate underline-offset-2 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

const reviewerMark: Record<PRReviewer["status"], { state?: PRCheckState; icon?: LucideIcon; className?: string; label: "pr.review.approved" | "pr.review.changesRequested" | "pr.review.pending" | "pr.tab.reviewerCommented" }> = {
	approved: { state: "passed", label: "pr.review.approved" },
	// Changes requested reads as a diff to make, not a failure.
	changes_requested: { icon: FileDiff, className: "text-error", label: "pr.review.changesRequested" },
	commented: { className: "text-passive", label: "pr.tab.reviewerCommented" },
	pending: { state: "pending", className: "text-warning", label: "pr.review.pending" },
};

/** What blocks the merge takes the mark its row has on the PR card; a reason with no row there keeps the alert. */
const blockMark: Partial<Record<NonNullable<ReturnType<typeof prSummaryBlockReason>>, { state?: PRCheckState; icon?: LucideIcon; className?: string }>> = {
	review: { state: "pending", className: "text-status-in-review" },
	changes: { icon: FileDiff, className: "text-error" },
	checks: { state: "failed" },
	checking: { state: "running" },
	cancelled: { state: "skipped" },
};

/** A mark of the side column: the card's glyph for a state, a hollow ring where there is none. */
function SideMark({ className, icon: Icon, state }: { className?: string; icon?: LucideIcon; state?: PRCheckState }) {
	if (Icon) return <Icon aria-hidden="true" className={cn(markClass, className)} />;
	return state
		? <CheckStateGlyph className={className} size="sm" state={state} />
		: <Circle aria-hidden="true" className={cn(markClass, className)} />;
}

/** Checks named in the side column at first; the rest open in place. */
const PR_TAB_CHECKS_SHOWN = 6;

const failedChecks = (checks: SessionPRSummary["ci"]["checks"] = []) => checks.filter((check) => checkTone[check.status].key === "failed").length;

/** A group of the side column: a quiet label, and its items under it (beside it when narrow). */
function SideGroup({ children, label, note }: { children: React.ReactNode; label?: string; note?: { label: string; text: string } }) {
	return (
		<div className="flex min-w-0 items-start gap-x-3 gap-y-1.5 border-t border-border/60 px-3.5 py-2 first:border-t-0 @3xl:flex-col @3xl:px-0 @3xl:py-3 @3xl:first:pt-0">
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
 * Whether a Cloud PR row is the control plane's read, not the session's own
 * facts standing in until that read lands (or while it fails): only the read
 * says checksListed, either way.
 */
const cloudPRRead = (pr: SessionPRSummary) => pr.checksListed !== undefined;

/**
 * A Cloud PR's checks for the side column. A control plane that lists every
 * check gives the whole list. An older one, or the session's facts before the
 * read, name only the failing checks: that list is partial and has no passed count.
 */
function cloudCheckList(pr: SessionPRSummary): { checks: SessionPRSummary["ci"]["checks"]; complete: boolean } {
	if (pr.checksListed === true) return { checks: pr.ci.checks ?? [], complete: true };
	return { checks: pr.ci.failingChecks.map(({ name, status, url }) => (url ? { name, status, url } : { name, status })), complete: false };
}

/**
 * A Cloud PR with no check listed. Read with every check listed, it has none
 * (GitHub calls an empty rollup unknown, so CI state doesn't matter); from an
 * older control plane, which lists only failing ones, it says the CI state it
 * read. "Checks unavailable" after a read that came back incomplete. Not read
 * yet: loading while the read is on its way, unavailable once it settled
 * without this PR (failed, or the control plane didn't list it).
 */
function CloudChecksEmpty({ pr, readSettled }: { pr: SessionPRSummary; readSettled: boolean }) {
	const { t } = useTranslation();
	if ((pr.mergeability.reasons ?? []).includes("github_checks_unavailable")) {
		return <span className={sideRowClass} title={t("pr.merge.checksUnavailableDetail")}><CircleAlert aria-hidden="true" className={cn(markClass, "text-warning")} />{t("pr.card.checksUnavailable")}</span>;
	}
	if (!cloudPRRead(pr)) return readSettled ? <SideEmpty>{t(prDetailsStatusMessage.unavailable)}</SideEmpty> : <SideLoading />;
	if (pr.checksListed === true) return <SideEmpty>{t("pr.tab.noChecks")}</SideEmpty>;
	const state: Record<SessionPRSummary["ci"]["state"], { glyph: PRCheckState; label: "pr.card.checksPassing" | "pr.card.checksPending" | "pr.card.checksFailing" | "pr.card.checksUnknown" }> = {
		passing: { glyph: "passed", label: "pr.card.checksPassing" },
		pending: { glyph: "running", label: "pr.card.checksPending" },
		failing: { glyph: "failed", label: "pr.card.checksFailing" },
		unknown: { glyph: "skipped", label: "pr.card.checksUnknown" },
	};
	const shown = state[pr.ci.state];
	return <span className={sideRowClass}><CheckStateGlyph size="sm" state={shown.glyph} />{t(shown.label)}</span>;
}

/**
 * What the PR waits on at a glance: who reviews it, each check by name, and
 * whether it can merge. Marks are one size and column, an avatar sits level
 * with its mark, and only a real result is filled in, so the eye lands on what
 * was decided. Nothing to report is plain text, a fact still being read is a
 * shape, and merge state stays away until there is one. It is the right
 * column of a wide tab, and a stacked block under the title of a narrow one
 * (with the inspector open beside it).
 */
function PRTabSide({ detailsFailed, hostId, pr, readSettled = true, session, sidebar = false }: {
	detailsFailed: boolean;
	hostId?: string;
	pr: SessionPRSummary;
	/** The session's PR summary read is no longer on its way (see useSessionPRRead). */
	readSettled?: boolean;
	session: WorkspaceSession;
	sidebar?: boolean;
}) {
	const { t } = useTranslation();
	const stack = usePRStack(pr, hostId, !session.cloud).data;
	const stackSection = usePRStackSection(pr, session, stack);
	// A Cloud PR's reviews and checks come with the control plane's summary:
	// loaded once that read lands, not while the session's facts stand in.
	const loaded = session.cloud ? cloudPRRead(pr) : Boolean(pr.detailsObservedAt);
	// Local details that are not coming say so; only a read still on its way is a
	// shape. A Cloud PR is still being read from the control plane until it is loaded.
	const detailsStatus = session.cloud ? (readSettled ? "unavailable" : "pending") : prDetailsStatus(pr, { cloud: false, failed: detailsFailed });
	const notLoaded = (status: PRDetailsStatus | undefined) =>
		status === "pending" || status === undefined ? <SideLoading /> : <SideEmpty>{t(prDetailsStatusMessage[status])}</SideEmpty>;
	const reviewers = prReviewers(pr);
	// A Cloud PR from an older control plane lists only its failing checks.
	const cloudChecks = session.cloud ? cloudCheckList(pr) : undefined;
	const listed = cloudChecks ?? listedChecks(pr);
	const checks = sortedChecks(listed.checks ?? []);
	// The tab is the full view: the rest of a long list opens here, not on the provider's site.
	const [allChecksShown, setAllChecksShown] = useState(false);
	const hiddenChecks = checks.length - PR_TAB_CHECKS_SHOWN;
	const shownChecks = allChecksShown ? checks : checks.slice(0, PR_TAB_CHECKS_SHOWN);
	const shownKeys = checkKeys(shownChecks);
	const checksListId = useId();
	// Checks that were skipped have no say, so they don't count against the total.
	const decidingChecks = checks.filter((check) => checkTone[check.status].key !== "skipped");
	const passedChecks = decidingChecks.filter((check) => checkTone[check.status].key === "passed").length;
	// Failures alone can't say how many passed.
	const checksNote = listed.complete && decidingChecks.length > 0 ? {
		label: t("pr.tab.checksPassed", { passed: passedChecks, total: decidingChecks.length }),
		text: `${passedChecks}/${decidingChecks.length}`,
	} : undefined;
	const landing = stackLayersToLand(stack?.stack, pr.number);
	const lowerBlock = landing ? stackBlocker(landing, pr.number) : undefined;
	const blockReason = prSummaryBlockReason(pr);
	const merge: { state?: PRCheckState; icon?: LucideIcon; className?: string; label: string } | undefined = pr.state !== "open" && pr.state !== "draft" ? undefined
		// Queued is on its way to merging, not blocked, whatever the provider says of a direct merge.
		: prMergeQueueEntry(pr) ? { state: "pending", label: t("pr.queue.card") }
		: pr.mergeability.state === "conflicting" ? { state: "failed", label: t("pr.card.mergeConflict") }
			: pr.state === "draft" || pr.mergeability.state === "unknown" ? undefined
				: lowerBlock ? { ...(lowerBlock.reason === "rebase" ? undefined : blockMark[lowerBlock.reason]), label: t("pr.stack.blocked", { number: lowerBlock.number, reason: t(stackBlockReasonLabel[lowerBlock.reason]) }) }
					// Ready, but only a maintainer can merge it: no pass mark, and not "Ready to merge".
					: prCanMerge(pr, { noChecks: prHasNoChecks(pr) }) ? (prMergeRoute(pr) === "maintainer" ? { label: t("pr.card.readyForMaintainer") } : { state: "passed", label: t("pr.card.readyToMerge") })
						: { ...(blockReason ? blockMark[blockReason] : undefined), label: blockReason === "checks" && failedChecks(checks) > 0 ? t("pr.blocker.checksFailing", { count: failedChecks(checks) }) : t(blockReason ? blockReasonLabel[blockReason] : "pr.card.mergeBlocked") };
	const stackGroup = stackSection ? (
		<SideGroup label={stackSection.label}>
			<PRStackSection hostId={hostId} pr={pr} section={stackSection} session={session} />
		</SideGroup>
	) : null;
	return (
		<aside aria-label={t("pr.tab.status")} className={cn("mb-3 flex min-w-0 flex-col rounded-xl border border-border/60 @3xl:absolute @3xl:mb-0 @3xl:w-[220px] @3xl:rounded-none @3xl:border-0", sidebar ? "@3xl:top-4 @3xl:right-4" : "@3xl:top-6 @3xl:right-6")} data-testid="pr-tab-side">
			{stack?.stack ? stackGroup : null}
			<SideGroup label={t("pr.tab.reviewers")}>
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
			</SideGroup>
			<SideGroup label={t("pr.tab.checks")} note={checksNote}>
				{checks.length > 0 ? (
					<div className="flex min-w-0 flex-col @3xl:w-full">
						<ul aria-label={t("pr.tab.checks")} className={sideListClass} id={checksListId}>
							{shownChecks.map((check, index) => {
								const tone = checkTone[check.status];
								return (
									<li className={sideRowClass} key={shownKeys[index]}>
										<CheckStateGlyph size="sm" state={tone.key} />
										{check.url ? <AppLink className={sideLinkClass} href={check.url} noHoverPreview rel="noopener noreferrer" target="_blank">{check.name}</AppLink> : <span className="min-w-0 truncate">{check.name}</span>}
										<span className="sr-only">{t(`pr.checks.status.${tone.key}`)}</span>
									</li>
								);
							})}
						</ul>
						{hiddenChecks > 0 ? (
							<button
								aria-controls={checksListId}
								aria-expanded={allChecksShown}
								className={cn(sideRowClass, "w-fit rounded-sm pl-6 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60")}
								onClick={() => setAllChecksShown((shown) => !shown)}
								type="button"
							>
								{allChecksShown ? t("pr.checks.showFewer") : t("pr.checks.more", { count: hiddenChecks })}
							</button>
						) : null}
						{listed.complete ? null : <span className="min-h-6 pl-6 text-control leading-6 text-passive" data-testid="pr-tab-checks-failing-only">{t("pr.checks.failingOnly")}</span>}
					</div>
				) : cloudChecks ? <CloudChecksEmpty pr={pr} readSettled={readSettled} /> : loaded ? <SideEmpty>{t("pr.tab.noChecks")}</SideEmpty> : notLoaded(detailsStatus)}
			</SideGroup>
			{merge ? (
				<SideGroup>
					<span className={sideRowClass}>
						{merge.state || merge.icon ? <SideMark className={merge.className} icon={merge.icon} state={merge.state} /> : <CircleAlert aria-hidden="true" className={cn(markClass, "text-warning")} />}
						<span className="min-w-0 truncate" title={merge.label}>{merge.label}</span>
					</span>
				</SideGroup>
			) : null}
			{stack?.stack ? null : stackGroup}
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
 * A PR in its own tab, beside the chat: its state (changed from the pill), title
 * and who opened it on top, then its description and its conversation as two
 * tabs, the things the sidebar's card only previews, with its reviewers, checks,
 * stack and merge state in a column beside them. Both tabs stay mounted so a
 * half-written comment survives a look at the description. Merge is here so the
 * tab works with the sidebar closed; labels and the branch's work stay on the card.
 */
export function PRTabPane({ active = true, hostId, onViewInDiff, request, session, url, variant = "tab" }: {
	/** Whether this PR is the tab on screen; others stay mounted behind it. */
	active?: boolean;
	hostId?: string;
	/** Opens a file's diff at a line, for a review thread's "View in diff". */
	onViewInDiff?: (target: { line?: number; path: string; threadId?: string }) => void;
	/** The part the card asked to show; a new key asks again. */
	request?: { section: PRTabSection; key: number };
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
	const read = useSessionPRRead(session, url, hostId);
	const readSettled = read.readSettled;
	// A Cloud PR's description, conversation, labels and commits come from its
	// control plane, as the local daemon's details do for a local PR.
	const cloudDetails = useCloudPRDetails(session.cloud ? { orgId: session.cloud.orgId, sessionId: session.id } : undefined, read.pr);
	const pr = cloudDetails.pr;
	const localDetailsFailed = usePRDetailsLoad(pr, session.id, hostId, !session.cloud);
	// A Cloud PR's details read waits for the control plane's row; a summary read
	// that settled without one (it failed, or left this PR out) never brings them.
	const cloudRowMissing = readSettled && read.pr !== undefined && read.pr.checksListed === undefined;
	const detailsFailed = session.cloud ? cloudDetails.failed || cloudRowMissing : localDetailsFailed;
	// Details that never come here: a Cloud control plane without the PR view.
	const detailsUnsupported = Boolean(session.cloud) && !cloudDetails.offered;
	const guest = session.cloud?.shared === true;
	const cloudTarget = session.cloud ? { orgId: session.cloud.orgId, viewOffered: cloudDetails.offered } : undefined;
	usePRNoChecksClock([pr]);
	const [section, setSection] = useState<PRTabSection>(request?.section ?? "summary");
	const scrollerRef = useRef<HTMLDivElement>(null);
	const stripRef = useRef<HTMLDivElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const requestKey = request?.key;
	const requestSection = request?.section;
	useEffect(() => {
		if (requestKey === undefined || !requestSection) return;
		setSection(requestSection);
		if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
	}, [requestKey, requestSection]);
	const ready = Boolean(pr);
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
			body.style.clipPath = under > 0 ? `inset(${under}px 0 0 0)` : "";
		};
		clip();
		scroller.addEventListener("scroll", clip, { passive: true });
		const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(clip);
		resize?.observe(scroller);
		resize?.observe(body);
		return () => {
			scroller.removeEventListener("scroll", clip);
			resize?.disconnect();
		};
	// The strip and body mount later on a Cloud PR whose offering resolves after it.
	}, [ready, detailsUnsupported]);
	// Past the top, the tabs are stuck under the window's edge: the other tab starts at its own top.
	const show = (next: string) => {
		setSection(next as PRTabSection);
		const scroller = scrollerRef.current;
		const body = bodyRef.current;
		if (!scroller || !body) return;
		const stuckAt = scroller.scrollTop + body.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (stripRef.current?.offsetHeight ?? 0);
		scroller.scrollTop = Math.min(scroller.scrollTop, stuckAt);
	};

	if (!pr) {
		return (
			<section className="flex h-full min-h-0 items-center justify-center bg-background" data-testid="pr-tab-pane">
				<p className="m-0 text-sm text-passive">{t("pr.tab.loading")}</p>
			</section>
		);
	}
	const comments = prCommentCount(pr);
	const canMerge = prCanMerge(pr, { noChecks: prHasNoChecks(pr) }) && Boolean(pr.url && pr.headSha);
	// The PR's own commits as the provider counts them, once its details are read.
	const commitCount = prCommitCount(pr);

	return (
		<section aria-label={t("pr.tab.label", { number: pr.number })} className="@container h-full min-h-0 bg-background" data-telemetry-surface="pr_tab" data-testid="pr-tab-pane">
			<div className="h-full overflow-y-auto" ref={scrollerRef}>
				<Tabs className={cn("relative mx-auto w-full max-w-[1080px] min-w-0", sidebar ? "px-4 @3xl:pr-[calc(1rem+252px)]" : "px-6 @3xl:pr-[calc(1.5rem+252px)]")} onValueChange={show} value={section}>
					<header className={cn("flex min-w-0 flex-col gap-2.5 pb-3", sidebar ? "pt-4" : "pt-6")}>
						<div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
							{/* A Cloud PR's state changes from here as its owner, where its control plane serves the PR view. */}
							<PRStateMenu cloud={cloudTarget} hostId={hostId} pr={pr} readOnly={Boolean(session.cloud) && (detailsUnsupported || guest)} sessionId={session.id} />
							<span className="min-w-0 truncate text-control text-muted-foreground">{pr.repo.split("/").pop()} #{pr.number}</span>
							<ProductExternalLink ariaLabel={t("pr.comments.openOnProvider")} className="ml-auto inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-muted px-2.5 text-control font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60" href={prBrowserUrl(pr)}>
								{pr.provider === "github" ? <GitHubIcon className="size-icon-sm" /> : <ArrowUpRight aria-hidden="true" className="size-icon-sm" />}
								<span className="hidden @md:inline">{t("pr.comments.openOnProvider")}</span>
							</ProductExternalLink>
						</div>
						<div className="flex min-w-0 flex-col items-start gap-2.5 @xl:flex-row @xl:gap-4">
							<h2 className={cn("m-0 min-w-0 flex-1 font-medium leading-tight text-foreground [overflow-wrap:anywhere]", sidebar ? "text-heading-sm" : "text-heading")}>{pr.title}</h2>
							{(pr.state === "open" || pr.state === "draft") && !session.cloud ? (
								<div className="max-w-full shrink-0">
									<PRActionButton canMerge={canMerge} hostId={hostId} pr={pr} sessionId={session.id} />
								</div>
							) : (pr.state === "open" || pr.state === "draft") && session.cloud ? (
								<div className="max-w-full shrink-0">
									<CloudPRActionButton
										canMerge={canMerge}
										cloudOrgId={session.cloud.orgId}
										guest={guest}
										hostId={hostId}
										pr={pr}
										projectId={session.workspaceId}
										sessionId={session.id}
										viewOffered={cloudDetails.offered}
									/>
								</div>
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
						</div>
					</header>
					<PRTabSide detailsFailed={detailsFailed} hostId={hostId} pr={pr} readSettled={readSettled} session={session} sidebar={sidebar} />
					{/* A Cloud control plane without the PR view sends no description or conversation: its view is the card above. */}
					{detailsUnsupported ? null : <>
					<div className="sticky top-0 z-10 border-b border-border bg-background" ref={stripRef}>
						<TabsList aria-label={t("pr.tab.label", { number: pr.number })} className="flex h-auto w-full justify-start gap-5 rounded-none bg-transparent p-0">
							<TabsTrigger className={tabClass} value="summary">
								<FileText aria-hidden="true" className="size-icon-sm" />
								{t("pr.tab.summary")}
							</TabsTrigger>
							<TabsTrigger className={tabClass} value="comments">
								<MessageSquare aria-hidden="true" className="size-icon-sm" />
								{t("pr.tab.comments")}
								{comments > 0 ? <span className="rounded-full bg-muted px-1.5 text-micro font-medium tabular-nums text-muted-foreground">{comments}</span> : null}
							</TabsTrigger>
						</TabsList>
					</div>
					<div className={cn("min-w-0", sidebar ? "py-4" : "py-5")} ref={bodyRef}>
						<TabsContent className="min-w-0 data-[state=inactive]:hidden" forceMount value="summary">
							<PRDescriptionBody cloud={detailsUnsupported} detailsFailed={detailsFailed} pr={pr} />
						</TabsContent>
						<TabsContent className="min-w-0 data-[state=inactive]:hidden" forceMount value="comments">
							<PRComments detailsFailed={detailsFailed} detailsUnsupported={detailsUnsupported} hostId={hostId} onViewInDiff={onViewInDiff} pr={pr} session={session} />
						</TabsContent>
					</div>
					</>}
				</Tabs>
			</div>
		</section>
	);
}

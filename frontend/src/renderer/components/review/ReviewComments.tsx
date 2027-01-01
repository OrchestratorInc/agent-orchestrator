import { InspectorSection, commentTextLines, inspectorEmptyClass, summaryPreview } from "@aoagents/product-ui";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { useQueryClient } from "@tanstack/react-query";
import { Reply } from "lucide-react";
import { useEffect, useId, useReducer, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Check, ChevronDown, ChevronRight, ChevronUp, FileCode2, Loader2, MoreVertical, Send } from "@/components/app-icons";
import type { cloudPRDetailsRecovery } from "../../hooks/useCloudPRDetails";
import type { SessionPRSummary } from "../../hooks/useSessionScmSummary";
import { prDetailsLoadQueryKey, usePRDetailsLoad } from "../../hooks/usePRDetailsLoad";
import { agentLabel } from "../../lib/agent-options";
import { sessionUiKey } from "../../lib/hosts";
import { formatTimeCompact } from "../../lib/format-time";
import { canonicalPRUrl, prDetailsStatus, prDetailsStatusMessage } from "../../lib/pr-display";
import { reviewCommentIsOpen, reviewerRowKey, type ReviewComment, type ReviewPRBlock, type ReviewReviewer, type ReviewReviewerStatus } from "../../lib/review-comments";
import { replyQuote } from "../../../../../packages/shared/review/review-messages";
import { cn } from "../../lib/utils";
import { useReviewSentKeys, useReviewSentStore } from "../../stores/review-sent-store";
import { AgentAvatar } from "../AgentAvatar";
import { RutoIllustration } from "../illustrations/RutoIllustration";
import { CloudDetailsNotice, PRAvatar, prCommentsIncomplete } from "../PRComments";
import { PRCommentComposer } from "../PRCommentComposer";
import { PRMarkdown, PRUrlContext } from "../PRMarkdown";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Pressable } from "../ui/pressable";

export type CloudReviewRead = { pr: SessionPRSummary; recovery?: ReturnType<typeof cloudPRDetailsRecovery> };

export type ReviewCommentActions = {
	/** Sends one comment to the worker agent. */
	onSend?: (comment: ReviewComment, block: ReviewPRBlock) => Promise<void>;
	/**
	 * Sends every open comment on a PR to the worker agent. `onSent` is called for
	 * each comment once it is delivered, so a failure partway keeps the ones that landed.
	 * Only those are marked sent: one a message had no room for stays unsent.
	 */
	onSendAll?: (block: ReviewPRBlock, comments: ReviewComment[], onSent: (comment: ReviewComment) => void) => Promise<void>;
	/** Resolves an inline thread on the provider. */
	onResolve?: (comment: ReviewComment, block: ReviewPRBlock) => Promise<void>;
	/** Posts a reply on the provider: in the thread, or quoting a review or comment. */
	onReply?: (comment: ReviewComment, block: ReviewPRBlock, body: string, files: File[]) => Promise<void>;
	/** Asks a provider reviewer to review again. */
	onRerequest?: (reviewerId: string, block: ReviewPRBlock) => Promise<void>;
	onViewInFile?: (comment: ReviewComment, block: ReviewPRBlock) => void;
	onOpenInBrowser?: (url: string) => void;
};

const verdictTone: Record<ReviewReviewerStatus, string> = {
	approved: "text-success",
	changes_requested: "text-status-in-review",
	commented: "text-muted-foreground",
	pending: "text-passive",
};

const verdictKey = {
	approved: "inspector.review.approved",
	changes_requested: "inspector.review.changesRequested",
	commented: "inspector.review.commented",
	pending: "inspector.review.requested",
} as const;

/** A GitLab merge request, from its summary or, before that loads, its URL. */
function onGitLab(block: ReviewPRBlock): boolean {
	return block.provider ? block.provider.provider === "gitlab" : /\/-\/merge_requests\/\d+/.test(block.webUrl);
}

export { summaryPreview };

/**
 * The Reviews tab's Comments: one list per open PR holding the Orchestrator
 * reviewer's comments and the provider's together, Open first and Resolved
 * behind a tab. A row is two lines (who and when, then where and the first
 * line of the text) and opens in place to the whole text and its actions.
 */
export function ReviewCommentsSection({
	actions,
	blocks,
	cloudDetails,
	hostId,
	loading,
	noPR,
	readOnly,
	sessionId,
}: {
	actions: ReviewCommentActions;
	blocks: ReviewPRBlock[];
	cloudDetails?: ReadonlyMap<string, CloudReviewRead>;
	hostId?: string;
	loading: boolean;
	noPR: boolean;
	/** Reached through a share: the comments show, but only the owner acts on them. */
	readOnly: boolean;
	sessionId: string;
}) {
	const { t } = useTranslation();
	// Threads resolved from here move to Resolved at once, until the provider's state says so itself.
	// Held here, not per card, so the section's count moves with the card's.
	const [resolvedHere, setResolvedHere] = useState<ReadonlySet<string>>(() => new Set());
	useEffect(() => {
		const confirmed = new Set(blocks.flatMap((block) => block.comments.filter((comment) => comment.resolved).map((comment) => resolvedKey(block, comment))));
		setResolvedHere((current) => ([...current].some((key) => confirmed.has(key)) ? new Set([...current].filter((key) => !confirmed.has(key))) : current));
	}, [blocks]);
	const incomplete = (block: ReviewPRBlock) => block.provider ? prCommentsIncomplete(block.provider) : Boolean(cloudDetails);
	const total = blocks.reduce(
		(count, block) => count + block.comments.filter((comment) => reviewCommentIsOpen(comment) && !resolvedHere.has(resolvedKey(block, comment))).length,
		0,
	);
	return (
		<InspectorSection fill={noPR} meta={total > 0 && !blocks.some(incomplete) ? t("inspector.review.openCount", { count: total }) : undefined} surface={false} title={t("inspector.review.comments")}>
			{noPR ? (
				<div className="flex flex-1 flex-col items-center justify-center px-5 py-6 text-center">
					<RutoIllustration className="mb-3" scene="reviewComments" size="panel" />
					<p className={cn(inspectorEmptyClass, "m-0 max-w-xs text-balance")}>{t("inspector.review.commentsEmptyNoPR")}</p>
				</div>
			) : loading && blocks.length === 0 ? (
				<p className={cn(inspectorEmptyClass, "m-0")}>{t("inspector.loadingReviews")}</p>
			) : (
				<div className="flex min-w-0 flex-col gap-2" data-testid="review-comments">
					{blocks.map((block) => (
						<ReviewPRBlockView
							actions={readOnly ? readOnlyActions(actions) : actions}
							block={block}
							cloudRead={cloudDetails?.get(canonicalPRUrl(block.prUrl) ?? block.prUrl)}
							incomplete={incomplete(block)}
							hostId={hostId}
							key={block.key}
							onResolved={(comment, resolved) => setResolvedHere((current) => {
								const next = new Set(current);
								const key = resolvedKey(block, comment);
								if (resolved) next.add(key);
								else next.delete(key);
								return next;
							})}
							resolvedHere={resolvedHere}
							sessionId={sessionId}
						/>
					))}
				</div>
			)}
		</InspectorSection>
	);
}

const resolvedKey = (block: ReviewPRBlock, comment: ReviewComment) => `${block.key}\u0000${comment.key}`;

/** A shared session reads everything and opens links, but changes nothing. */
function readOnlyActions(actions: ReviewCommentActions): ReviewCommentActions {
	return { onViewInFile: actions.onViewInFile, onOpenInBrowser: actions.onOpenInBrowser };
}

function ReviewPRBlockView({
	actions,
	block,
	cloudRead,
	hostId,
	incomplete,
	onResolved,
	resolvedHere,
	sessionId,
}: {
	actions: ReviewCommentActions;
	block: ReviewPRBlock;
	cloudRead?: CloudReviewRead;
	hostId?: string;
	incomplete: boolean;
	onResolved: (comment: ReviewComment, resolved: boolean) => void;
	resolvedHere: ReadonlySet<string>;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(true);
	const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
	const [view, setView] = useState<"open" | "resolved">("open");
	// A row the person opened or folded keeps that; otherwise an open comment not yet
	// sent to the worker starts open, so its Send to agent is in reach, and the rest fold.
	const [expandedHere, setExpandedHere] = useState<ReadonlyMap<string, boolean>>(() => new Map());
	// Sent by hand, remembered per session so a reopened tab still shows it and Send all skips it.
	const sentStoreKey = sessionUiKey(sessionId, hostId);
	const sent = useReviewSentKeys(sentStoreKey);
	// Comments on their way to the worker, from a row or Send all, so the other cannot send them twice.
	// A ref, so two clicks before the next render still see each other.
	const sending = useRef<Set<string>>(new Set());
	const [, rerender] = useReducer((count: number) => count + 1, 0);
	const [sendingAll, setSendingAll] = useState(false);
	const [sendAllError, setSendAllError] = useState(false);
	// One re-request per reviewer at a time: the Reviewers menu and a review's row
	// ask through here, and a second ask while one is out waits on that one.
	const rerequests = useRef<Map<string, Promise<void>>>(new Map());
	const onRerequest = actions.onRerequest;
	const cardActions: ReviewCommentActions = onRerequest ? {
		...actions,
		onRerequest: (reviewerId, target) => {
			const key = reviewerId.trim().toLowerCase();
			const pending = rerequests.current.get(key);
			if (pending) return pending;
			const request = onRerequest(reviewerId, target).finally(() => rerequests.current.delete(key));
			rerequests.current.set(key, request);
			return request;
		},
	} : actions;
	const listId = useId();
	const queryClient = useQueryClient();
	// The SCM observer reads a PR's threads only for PRs it follows; ask for the rest.
	const detailsFailed = usePRDetailsLoad(block.provider, sessionId, hostId, open);
	const detailsStatus = block.provider ? prDetailsStatus(block.provider, { failed: detailsFailed }) : undefined;
	const detailsMissing = detailsStatus === "unavailable" || detailsStatus === "unsupported";
	// Resetting the read runs it again, with its retries.
	const retryDetails = () => {
		if (block.provider) void queryClient.resetQueries({ queryKey: prDetailsLoadQueryKey(block.provider.url, hostId) });
	};

	const comments = block.comments.map((comment) => (resolvedHere.has(resolvedKey(block, comment)) ? { ...comment, resolved: true } : comment));
	const openComments = comments.filter(reviewCommentIsOpen);
	const resolvedComments = comments.filter((comment) => !reviewCommentIsOpen(comment));
	const shown = view === "open" ? openComments : resolvedComments;
	const isSent = (comment: ReviewComment) => comment.delivered || sent.has(comment.sentKey);
	// An approval asks nothing of the worker: it can still be sent by hand, but
	// Send all skips it and it starts folded.
	const isApproval = (comment: ReviewComment) => comment.kind === "summary" && comment.verdict === "approved";
	// Only a comment with text can be sent, one at a time or all together.
	const unsent = openComments.filter((comment) => Boolean(comment.body) && !isApproval(comment) && !isSent(comment) && !sending.current.has(comment.sentKey));
	const markSent = (keys: string[]) => useReviewSentStore.getState().markSent(sentStoreKey, keys);
	const hold = (keys: string[], held: boolean) => {
		for (const key of keys) {
			if (held) sending.current.add(key);
			else sending.current.delete(key);
		}
		rerender();
	};
	const awaitingSend = (comment: ReviewComment) =>
		Boolean(actions.onSend) && reviewCommentIsOpen(comment) && Boolean(comment.body) && !isApproval(comment) && !isSent(comment);
	const isExpanded = (comment: ReviewComment) => expandedHere.get(comment.key) ?? (view === "open" && awaitingSend(comment));
	const meta = block.repository ? `#${block.number} · ${block.repository}` : `#${block.number}`;

	const sendOne = async (comment: ReviewComment) => {
		if (!actions.onSend || sending.current.has(comment.sentKey) || isSent(comment)) return;
		hold([comment.sentKey], true);
		try {
			await actions.onSend(comment, block);
			// Stays open so "Sent to agent" shows where it was pressed.
			setExpandedHere((current) => (current.has(comment.key) ? current : new Map(current).set(comment.key, true)));
			markSent([comment.sentKey]);
		} finally {
			hold([comment.sentKey], false);
		}
	};
	const sendAll = async () => {
		const batch = unsent.filter((comment) => !sending.current.has(comment.sentKey));
		if (!actions.onSendAll || batch.length === 0) return;
		const keys = batch.map((comment) => comment.sentKey);
		hold(keys, true);
		setSendingAll(true);
		setSendAllError(false);
		try {
			await actions.onSendAll(block, batch, (comment) => markSent([comment.sentKey]));
		} catch {
			setSendAllError(true);
		} finally {
			hold(keys, false);
			setSendingAll(false);
		}
	};

	const toolbar = (
		<>
			<ReviewersMenu actions={cardActions} block={block} />
			<PRActionsMenu
				block={block}
				onOpenInBrowser={actions.onOpenInBrowser}
				onSendAll={actions.onSendAll && unsent.length > 0 ? () => void sendAll() : undefined}
				sendAllError={sendAllError}
				sendingAll={sendingAll}
			/>
		</>
	);
	// The PR's threads could not be read: say so above whatever the summary already gave,
	// which stays while Retry runs.
	const detailsFailedRow = cloudRead ? (
		cloudRead.recovery ? (
			<div className="px-3"><CloudDetailsNotice pr={cloudRead.pr} read={cloudRead.recovery} /></div>
		) : <p className={cn(inspectorEmptyClass, "m-0 px-3 py-2")} role="status">{t("inspector.loadingReviews")}</p>
	) : incomplete && block.provider ? (
		<p className={cn(inspectorEmptyClass, "m-0 px-3 py-2")} role="status">{t("pr.details.partial", { sections: t("pr.tab.comments") })}</p>
	) : detailsMissing ? (
		<div className={cn("flex min-w-0 items-center justify-between gap-2 px-3 py-2", comments.length > 0 ? "border-b border-border/60" : "border-t border-border/60")}>
			<p className={cn(inspectorEmptyClass, "m-0")} role="status">{t(prDetailsStatusMessage[detailsStatus])}</p>
			{detailsStatus === "unavailable" ? <Button onClick={retryDetails} size="xs" variant="quiet">{t("inspector.review.retry")}</Button> : null}
		</div>
	) : null;

	// Nothing to read: one row, the PR and its menus, with no list to open.
	if (comments.length === 0) {
		const label = detailsStatus === "pending" ? t("inspector.loadingReviews") : t("inspector.review.noComments");
		return (
			<article className="min-w-0 rounded-lg border border-border/60" data-testid="review-pr-block">
				<div className="flex w-full min-w-0 select-none items-center gap-2 py-2.5 pr-2 pl-3" data-testid="review-pr-row">
					{/* Holds the chevron's place, so titles line up with the cards that open. */}
					<span aria-hidden="true" className="size-icon-xs shrink-0" />
					<span className="flex min-w-0 flex-1 flex-col gap-0.5">
						<span className="break-words text-label font-semibold leading-snug text-foreground">{block.title}</span>
						<span className="text-caption tabular-nums text-passive">
							{meta}
							{detailsMissing || incomplete ? null : ` · ${label}`}
						</span>
					</span>
					<span className="flex shrink-0 items-center gap-1">{toolbar}</span>
				</div>
				{detailsFailedRow}
			</article>
		);
	}

	return (
		<article className="min-w-0 rounded-lg border border-border/60" data-testid="review-pr-block">
			<Pressable
				aria-controls={open ? listId : undefined}
				aria-expanded={open}
				className="group flex w-full min-w-0 select-none items-start gap-2 rounded-lg px-3 py-2.5"
				data-testid="review-pr-row"
				onClick={() => setOpen((current) => !current)}
			>
				{open ? <ChevronDown aria-hidden="true" className="mt-[3.65px] size-icon-xs shrink-0 text-passive transition-colors group-hover:text-foreground" /> : <ChevronRight aria-hidden="true" className="mt-[3.65px] size-icon-xs shrink-0 text-passive transition-colors group-hover:text-foreground" />}
				<span className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="break-words text-label font-semibold leading-snug text-foreground">{block.title}</span>
					<span className="text-caption tabular-nums text-passive transition-colors group-hover:text-muted-foreground">{meta}</span>
				</span>
				{/* Open, the tabs carry the counts; folded, the header says what is waiting. */}
				{!open && !incomplete ? (
					<span className={cn("mt-0.5 shrink-0 whitespace-nowrap text-caption", openComments.length > 0 ? "font-medium text-status-in-review" : "text-passive")}>
						{openComments.length > 0 ? t("inspector.review.openCount", { count: openComments.length }) : t("inspector.review.allResolved")}
					</span>
				) : null}
			</Pressable>
			{open ? (
				<TabsPrimitive.Root
					id={listId}
					onValueChange={(next) => { setView(next === "resolved" ? "resolved" : "open"); setExpandedHere(new Map()); }}
					value={view}
				>
					<div className="flex min-w-0 select-none items-center gap-1 border-b border-border/60 pr-2 pb-1.5 pl-3">
						<TabsPrimitive.List aria-label={t("inspector.review.comments")} className="flex items-center gap-0.5">
							<TabsPrimitive.Trigger asChild value="open">
								<Button data-active={view === "open"} size="xs" variant="quiet">
									{t("inspector.review.tabOpen")}
									{incomplete ? null : <span className="tabular-nums text-passive">{openComments.length}</span>}
								</Button>
							</TabsPrimitive.Trigger>
							<TabsPrimitive.Trigger asChild value="resolved">
								<Button data-active={view === "resolved"} size="xs" variant="quiet">
									{t("inspector.review.tabResolved")}
									{incomplete ? null : <span className="tabular-nums text-passive">{resolvedComments.length}</span>}
								</Button>
							</TabsPrimitive.Trigger>
						</TabsPrimitive.List>
						<span className="ml-auto" />
						{toolbar}
					</div>
					{detailsFailedRow}
					{(["open", "resolved"] as const).map((tab) => (
						<TabsPrimitive.Content className="outline-none" key={tab} value={tab}>
							{shown.length > 0 ? (
								<div className="divide-y divide-border/60">
									{shown.map((comment) => (
										<ReviewCommentRow
											actions={cardActions}
											block={block}
											comment={comment}
											expanded={isExpanded(comment)}
											key={comment.key}
											onExpandedChange={(next) => setExpandedHere((current) => new Map(current).set(comment.key, next))}
											resolveFailed={failed.has(comment.key)}
											onResolved={(resolved) => {
												onResolved(comment, resolved);
												setFailed(current => {
													const next = new Set(current);
													if (resolved) next.delete(comment.key);
													else next.add(comment.key);
													return next;
												});
											}}
											onSend={() => sendOne(comment)}
											sending={sending.current.has(comment.sentKey)}
											sent={isSent(comment)}
										/>
									))}
								</div>
							) : incomplete ? null : (
								<p className={cn(inspectorEmptyClass, "m-0 px-3 py-3.5")}>
									{view === "open" ? t("inspector.review.noOpenComments") : t("inspector.review.nothingResolved")}
								</p>
							)}
						</TabsPrimitive.Content>
					))}
				</TabsPrimitive.Root>
			) : null}
		</article>
	);
}

function ReviewerAvatar({ reviewer }: { reviewer: Pick<ReviewReviewer, "orchestrator" | "harness" | "id" | "isBot"> }) {
	return reviewer.orchestrator
		? <AgentAvatar className="size-4 shrink-0" decorative provider={reviewer.harness || "reviewer"} />
		: <PRAvatar bot={reviewer.isBot} name={reviewer.id} size="sm" />;
}

/**
 * Who reviewed the PR and where each stands; picking a provider reviewer asks
 * them again. The Orchestrator row only shows its verdict: a review runs for
 * the whole session, so it starts from Review now, not from one PR's list.
 */
function ReviewersMenu({ actions, block }: { actions: ReviewCommentActions; block: ReviewPRBlock }) {
	const { t } = useTranslation();
	// Who was asked again, with the status the provider showed then. Pending shows
	// until the provider's status moves: it confirms the request or a newer review lands.
	const [asked, setAsked] = useState<ReadonlyMap<string, ReviewReviewerStatus>>(() => new Map());
	const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
	if (block.reviewers.length === 0) return null;
	const rerequest = async (reviewer: ReviewReviewer) => {
		if (!actions.onRerequest) return;
		setFailed((current) => { const next = new Set(current); next.delete(reviewerRowKey(reviewer)); return next; });
		try {
			await actions.onRerequest(reviewer.id, block);
			setAsked((current) => new Map(current).set(reviewerRowKey(reviewer), reviewer.status));
		} catch {
			setFailed((current) => new Set(current).add(reviewerRowKey(reviewer)));
		}
	};
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button aria-label={t("inspector.review.reviewers")} className="gap-0 px-1" size="xs" title={t("inspector.review.reviewers")} variant="quiet">
					{block.reviewers.slice(0, 4).map((reviewer, index) => (
						<span className={cn("inline-flex rounded-full ring-2 ring-background", index > 0 && "-ml-1")} key={reviewerRowKey(reviewer)}>
							<ReviewerAvatar reviewer={reviewer} />
						</span>
					))}
					{block.reviewers.length > 4 ? <span className="pl-1 text-caption tabular-nums text-passive">+{block.reviewers.length - 4}</span> : null}
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-64">
				<DropdownMenuLabel>{t("inspector.review.reviewersHint")}</DropdownMenuLabel>
				{block.reviewers.map((reviewer) => {
					const rowKey = reviewerRowKey(reviewer);
					const waiting = asked.has(rowKey) && asked.get(rowKey) === reviewer.status;
					const status = waiting ? "pending" : reviewer.status;
					const canAct = !reviewer.orchestrator && reviewer.canRerequest && !waiting && Boolean(actions.onRerequest);
					return (
						<DropdownMenuItem
							disabled={!canAct}
							key={rowKey}
							onSelect={() => void rerequest(reviewer)}
						>
							<ReviewerAvatar reviewer={reviewer} />
							<span className="min-w-0 truncate">{reviewer.orchestrator ? t("inspector.review.orchestrator") : reviewer.id}</span>
							<span className={cn("ml-auto inline-flex shrink-0 items-center gap-1.5 text-caption font-medium", failed.has(rowKey) ? "text-error" : verdictTone[status])}>
								{failed.has(rowKey) ? t("inspector.rereviewRequestFailed") : (
									<>
										<span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
										{t(verdictKey[status])}
									</>
								)}
							</span>
						</DropdownMenuItem>
					);
				})}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function PRActionsMenu({
	block,
	onOpenInBrowser,
	onSendAll,
	sendAllError,
	sendingAll,
}: {
	block: ReviewPRBlock;
	onOpenInBrowser?: (url: string) => void;
	onSendAll?: () => void;
	sendAllError: boolean;
	sendingAll: boolean;
}) {
	const { t } = useTranslation();
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button aria-label={t("inspector.review.prActions")} size="icon-xs" title={t("inspector.review.prActions")} variant="quiet">
					{sendingAll ? <Loader2 aria-hidden="true" className="size-icon-sm animate-spin" /> : <MoreVertical aria-hidden="true" className="size-icon-sm" />}
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="min-w-52">
				{onSendAll ? (
					<DropdownMenuItem disabled={sendingAll} onSelect={onSendAll}>
						<Send aria-hidden="true" />
						{sendAllError ? t("inspector.sendToWorkerAgentError") : t("inspector.review.sendAllOpen")}
					</DropdownMenuItem>
				) : null}
				<DropdownMenuItem onSelect={() => window.open(block.webUrl, "_blank", "noopener,noreferrer")}>
					<ArrowUpRight aria-hidden="true" />
					{onGitLab(block) ? t("inspector.review.openMROnGitLab") : t("inspector.review.openPROnProvider")}
				</DropdownMenuItem>
				{onOpenInBrowser ? (
					<DropdownMenuItem onSelect={() => onOpenInBrowser(block.webUrl)}>{t("inspector.openInAOBrowser")}</DropdownMenuItem>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

type Busy = "idle" | "busy" | "error";

function ReviewCommentRow({
	actions,
	block,
	comment,
	expanded,
	onExpandedChange,
	resolveFailed,
	onResolved,
	onSend,
	sending,
	sent,
}: {
	actions: ReviewCommentActions;
	block: ReviewPRBlock;
	comment: ReviewComment;
	expanded: boolean;
	onExpandedChange: (expanded: boolean) => void;
	resolveFailed: boolean;
	onResolved: (resolved: boolean) => void;
	/** Sends through the card, which keeps a row send and Send all from sending it twice. */
	onSend: () => Promise<void>;
	/** On its way to the worker, from this row or Send all. */
	sending: boolean;
	sent: boolean;
}) {
	const { t } = useTranslation();
	const bodyId = useId();
	const [sendState, setSendState] = useState<Busy>("idle");
	const [resolving, setResolving] = useState(false);
	const [rerequestState, setRerequestState] = useState<Busy>("idle");
	const [replying, setReplying] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const [replyState, setReplyState] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
	useEffect(() => {
		if (!expanded) setReplying(false);
	}, [expanded]);

	const orchestrator = comment.source === "orchestrator";
	const name = orchestrator ? t("inspector.review.orchestrator") : comment.author;
	const location = comment.file ? `${comment.file}${comment.line ? `:${comment.line}` : ""}` : "";
	const shortLocation = comment.file ? `${comment.file.split("/").pop()}${comment.line ? `:${comment.line}` : ""}` : "";
	const preview = summaryPreview(
		commentTextLines(comment.body),
		comment.kind === "summary" && comment.verdict ? [t(verdictKey[comment.verdict]), t(verdictKey[comment.verdict], { lng: "en" })] : [],
	);
	const canSend = Boolean(actions.onSend) && !comment.resolved && !comment.earlier && Boolean(comment.body);
	const canResolve = Boolean(actions.onResolve) && comment.kind === "inline" && !comment.resolved && Boolean(comment.url);
	// A thread takes a reply in place; a provider review or comment is answered by quoting it.
	const replyOffered = Boolean(actions.onReply) && block.provider?.provider === "github"
		&& (comment.kind === "inline" ? Boolean(comment.threadId) : comment.source === "provider");

	const sendBusy = sendState === "busy" || sending;
	const send = async () => {
		if (!actions.onSend || sendBusy || sent) return;
		setSendState("busy");
		try {
			await onSend();
			setSendState("idle");
		} catch {
			setSendState("error");
		}
	};
	const rerequest = async (reviewerId: string) => {
		if (!actions.onRerequest || rerequestState === "busy") return;
		setRerequestState("busy");
		try {
			await actions.onRerequest(reviewerId, block);
			setRerequestState("idle");
		} catch {
			setRerequestState("error");
		}
	};
	const resolve = async () => {
		if (!actions.onResolve || resolving) return;
		setResolving(true);
		if (!replying) onResolved(true);
		try {
			await actions.onResolve(comment, block);
			if (replying) onResolved(true);
			onExpandedChange(false);
		} catch {
			setResolving(false);
			onResolved(false);
		}
	};
	const reply = async (body: string, files: File[]) => {
		if (!actions.onReply) return;
		setReplyState({ busy: true, error: null });
		try {
			await actions.onReply(comment, block, body, files);
			setReplyState({ busy: false, error: null });
			setReplying(false);
		} catch (error) {
			setReplyState({ busy: false, error: error instanceof Error ? error.message : t("pr.comments.postFailed") });
			throw error;
		}
	};
	const copy = (value: string) => void navigator.clipboard?.writeText(value).catch(() => {});
	// A click anywhere on a folded row opens it; its buttons and links act on their own.
	const openFromRow = (event: MouseEvent<HTMLElement>) => {
		if (expanded || (event.target as HTMLElement).closest("button, a, [role='menuitem']")) return;
		onExpandedChange(true);
	};

	const where = comment.kind === "summary" && comment.verdict ? (
		<span className={cn("inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-caption font-medium", verdictTone[comment.verdict])}>
			<span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
			{t(verdictKey[comment.verdict])}
		</span>
	) : location ? (
		<span className="inline-flex min-w-0 max-w-full shrink-0 items-center gap-1 rounded-sm bg-muted/70 px-1.5 py-px text-caption text-foreground" title={location}>
			<FileCode2 aria-hidden="true" className="size-icon-xs shrink-0" />
			<span className="truncate">{expanded ? location : shortLocation}</span>
		</span>
	) : null;

	const menuItems: ReactNode[] = [];
	if (canSend && !sent) menuItems.push(<DropdownMenuItem disabled={sendBusy} key="send" onSelect={() => void send()}>{t("pr.comments.sendToAgent")}</DropdownMenuItem>);
	if (canResolve) menuItems.push(<DropdownMenuItem disabled={resolving} key="resolve" onSelect={() => void resolve()}>{t("pr.comments.resolve")}</DropdownMenuItem>);
	if (comment.file && actions.onViewInFile) menuItems.push(<DropdownMenuItem key="file" onSelect={() => actions.onViewInFile?.(comment, block)}>{t("inspector.viewInFile")}</DropdownMenuItem>);
	if (replyOffered && !comment.resolved) menuItems.push(<DropdownMenuItem key="reply" onSelect={() => { onExpandedChange(true); setReplying(true); }}>{t("pr.comments.reply")}</DropdownMenuItem>);
	if (comment.rerequestReviewerId && actions.onRerequest) {
		const reviewerId = comment.rerequestReviewerId;
		menuItems.push(<DropdownMenuItem disabled={rerequestState === "busy"} key="rerequest" onSelect={() => void rerequest(reviewerId)}>{t("inspector.requestRereviewPR")}</DropdownMenuItem>);
	}
	if (comment.url) {
		const url = comment.url;
		if (menuItems.length > 0) menuItems.push(<DropdownMenuSeparator key="links" />);
		menuItems.push(<DropdownMenuItem key="provider" onSelect={() => window.open(url, "_blank", "noopener,noreferrer")}>{onGitLab(block) ? t("inspector.review.openOnGitLab") : t("pr.comments.openOnProvider")}</DropdownMenuItem>);
		if (actions.onOpenInBrowser) menuItems.push(<DropdownMenuItem key="browser" onSelect={() => actions.onOpenInBrowser?.(url)}>{t("inspector.openInAOBrowser")}</DropdownMenuItem>);
		menuItems.push(<DropdownMenuItem key="copy" onSelect={() => copy(url)}>{t("pr.comments.copyLink")}</DropdownMenuItem>);
	}
	const menu = menuItems.length > 0 ? (
		<DropdownMenu onOpenChange={setMenuOpen}>
			<DropdownMenuTrigger asChild>
				<Button
					aria-label={t("pr.comments.actionsFor", { name })}
					className={cn("-mr-1", !expanded && "opacity-0 group-hover/review-row:opacity-100 group-focus-within/review-row:opacity-100 data-[state=open]:opacity-100")}
					size="icon-xs"
					variant="quiet"
				>
					<MoreVertical aria-hidden="true" className="size-icon-sm" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="min-w-44">{menuItems}</DropdownMenuContent>
		</DropdownMenu>
	) : null;

	return (
		<div
			className={cn("group/review-row relative min-w-0 select-none px-3 py-2 text-xs transition-colors", expanded ? "bg-interactive-hover/40" : "hover:bg-interactive-hover/30")}
			data-kind={comment.kind}
			data-pointer-control={expanded ? undefined : ""}
			data-testid="review-comment"
			onClick={openFromRow}
		>
			<div className="flex min-w-0 items-center gap-1.5">
				<Pressable
					aria-controls={expanded ? bodyId : undefined}
					aria-expanded={expanded}
					className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm focus-visible:ring-2 focus-visible:ring-ring/60"
					onClick={() => onExpandedChange(!expanded)}
				>
					{orchestrator ? <AgentAvatar className="size-4 shrink-0" decorative provider={comment.harness || "reviewer"} /> : <PRAvatar bot={comment.isBot} name={comment.author} size="sm" />}
					{/* The agent logo says which agent reviewed; its name is on hover. */}
					<span className="truncate font-medium text-foreground" title={orchestrator && comment.harness ? `${name} · ${agentLabel(comment.harness)}` : undefined}>{name}</span>
					{!orchestrator && comment.isBot ? <span className="shrink-0 text-caption text-passive">{t("pr.comments.bot")}</span> : null}
					{comment.resolved || resolving ? <span className="shrink-0 text-caption text-success">{t("pr.comments.resolvedTag")}</span> : null}
					{comment.earlier ? <span className="shrink-0 text-caption text-passive">{t("inspector.review.earlier")}</span> : null}
					{comment.requestedByAgent ? <span className="min-w-0 truncate text-caption text-passive">{t("inspector.review.requestedByAgent")}</span> : null}
				</Pressable>
				{sent && !expanded ? (
					<span aria-label={t("pr.comments.sentToAgent")} className="shrink-0 whitespace-nowrap text-caption text-passive" role="status">{t("pr.comments.sentToAgent")}</span>
				) : null}
				{/* The time holds the row's right edge; on hover or focus its actions take its place, so nothing moves. */}
				<span className={cn("relative flex h-6 shrink-0 items-center justify-end gap-1", menu && "min-w-6")}>
					{comment.at ? (
						<span
							className={cn("text-caption tabular-nums text-passive", menu && !expanded && (menuOpen ? "invisible" : "group-hover/review-row:invisible group-focus-within/review-row:invisible"))}
							title={comment.at}
						>
							{formatTimeCompact(comment.at)}
						</span>
					) : null}
					{menu ? <span className={cn("flex items-center", !expanded && "absolute inset-y-0 right-0")}>{menu}</span> : null}
				</span>
			</div>
			{expanded ? (
				<div className="flex min-w-0 flex-col gap-1.5 pt-1 pl-5.5" id={bodyId}>
					{where ? <div className="flex min-w-0">{where}</div> : null}
					<div className="min-w-0 cursor-text select-text text-muted-foreground">
						<PRUrlContext value={block.webUrl}><PRMarkdown body={comment.body} /></PRUrlContext>
					</div>
					{comment.replies.map((replyItem) => (
						<div className="flex min-w-0 flex-col gap-1 border-l-2 border-border-strong pl-2.5" data-testid="review-comment-reply" key={replyItem.id}>
							<span className="flex min-w-0 items-center gap-1.5">
								<PRAvatar bot={replyItem.isBot} name={replyItem.author} size="sm" />
								<span className="truncate font-medium text-foreground">{replyItem.author}</span>
								{replyItem.createdAt ? <span className="text-caption tabular-nums text-passive">{formatTimeCompact(replyItem.createdAt)}</span> : null}
							</span>
							<div className="min-w-0 cursor-text select-text"><PRUrlContext value={block.webUrl}><PRMarkdown body={replyItem.body} /></PRUrlContext></div>
						</div>
					))}
					<div className="-ml-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pt-0.5">
						{canSend && sent ? (
							// Done, not an action: reads as a fact where Send to agent was.
							<span aria-label={t("pr.comments.sentToAgent")} className="inline-flex h-6 items-center gap-1.5 px-1.5 text-xs font-medium text-muted-foreground" role="status">
								<Check aria-hidden="true" className="size-icon-sm text-success" />
								{t("pr.comments.sentToAgent")}
							</span>
						) : canSend ? (
							<FootAction disabled={sendBusy} icon={sendBusy ? <Loader2 className="animate-spin" /> : <Send />} onClick={() => void send()}>
								{t("pr.comments.sendToAgent")}
							</FootAction>
						) : null}
						{replyOffered && !replying ? <FootAction icon={<Reply />} onClick={() => setReplying(true)}>{t("pr.comments.reply")}</FootAction> : null}
						{comment.url ? (
							<FootAction icon={<ArrowUpRight />} onClick={() => window.open(comment.url, "_blank", "noopener,noreferrer")}>{onGitLab(block) ? t("inspector.review.openOnGitLab") : t("pr.comments.openOnProvider")}</FootAction>
						) : null}
						<FootAction className="ml-auto" iconAfter={<ChevronUp />} onClick={() => onExpandedChange(false)}>{t("pr.comments.collapse")}</FootAction>
					</div>
					{replying ? (
						<PRCommentComposer
							autoFocus
							busy={replyState.busy}
							error={replyState.error}
							initial={comment.kind === "inline" ? "" : replyQuote(comment.author, comment.body)}
							onCancel={() => setReplying(false)}
							onEdit={() => setReplyState((current) => (current.error ? { ...current, error: null } : current))}
							onSubmit={reply}
							placeholder={t("pr.comments.replyPlaceholder")}
							submitLabel={t("pr.comments.reply")}
						/>
					) : null}
					{sendState === "error" ? <p className="m-0 text-caption font-medium text-error" role="status">{t("pr.comments.sendFailed")}</p> : null}
					{resolveFailed ? <p className="m-0 text-caption font-medium text-error" role="status">{t("pr.comments.resolveFailed")}</p> : null}
					{rerequestState === "error" ? <p className="m-0 text-caption font-medium text-error" role="status">{t("inspector.rereviewRequestFailed")}</p> : null}
				</div>
			) : (
				<div className="flex min-w-0 items-center gap-1.5 pt-0.5 pl-5.5 text-muted-foreground">
					{where}
					<span className="min-w-0 truncate">{preview}</span>
				</div>
			)}
			{!expanded && (sendState === "error" || resolveFailed || rerequestState === "error") ? (
				<p className="m-0 pt-1 pl-5.5 text-caption font-medium text-error" role="status">
					{sendState === "error" ? t("pr.comments.sendFailed") : resolveFailed ? t("pr.comments.resolveFailed") : t("inspector.rereviewRequestFailed")}
				</p>
			) : null}
		</div>
	);
}

/** A quiet text action under an opened comment, as on the PR tab's cards. */
function FootAction({
	children,
	className,
	disabled,
	icon,
	iconAfter,
	onClick,
}: {
	children: ReactNode;
	className?: string;
	disabled?: boolean;
	icon?: ReactNode;
	iconAfter?: ReactNode;
	onClick: () => void;
}) {
	return (
		<Button
			className={cn("gap-1.5 px-1.5 font-medium [&_svg]:size-icon-sm", className)}
			disabled={disabled}
			onClick={onClick}
			size="xs"
			variant="quiet"
		>
			{icon}
			{children}
			{iconAfter}
		</Button>
	);
}

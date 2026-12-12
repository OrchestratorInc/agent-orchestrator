import {
	Fragment,
	forwardRef,
	useState,
	type HTMLAttributes,
	type ReactNode,
} from "react";
import type { ExternalLinkComponent } from "./external-link";
import {
	CircleDotIcon,
	GitBranchIcon,
	GitPullRequestIcon,
	LoaderCircleIcon,
	MessageSquareIcon,
} from "./icons";
import {
	attentionZone,
	defaultProductUITranslator,
	getDisplayStatusLabel,
	getKanbanColumnView,
	getSessionStatusView,
	toKanbanColumn,
	type KanbanColumnView,
	type ProductUITranslator,
} from "./session-presentation";
import type { KanbanColumn, SessionActivity, SessionStatus } from "./session-models";
import { branchTopic } from "./formatting";
import { UserAvatar } from "./UserAvatar";
import { cn } from "./utils";

export type BoardSessionPresentation = {
	activity?: SessionActivity;
	branch?: string;
	id: string;
	/**
	 * Daemon-derived lane placement. Absent only for fixtures and for a daemon
	 * too old to send one; {@link toKanbanColumn} then keeps the placement the
	 * session's status already implied.
	 */
	kanbanColumn?: KanbanColumn;
	/**
	 * Daemon-derived phrase for what is happening inside {@link kanbanColumn}
	 * ("Fixing CI failures", "Awaiting review"), replacing {@link status} as
	 * the card's status text. Translated via `getDisplayStatusLabel` for known
	 * phrases (see {@link DisplayStatus}); an unrecognized one -- a newer
	 * daemon that shipped a phrase before this build -- renders as the raw,
	 * already-renderable English text the API guarantees. The card styles the
	 * phrase with its daemon-owned Kanban column, so presentation never has to
	 * infer lifecycle semantics from human-readable copy. A daemon too old to
	 * send one falls back to the translated {@link status} label.
	 */
	displayStatus?: string;
	/**
	 * Daemon-derived note on what happens next to the session's open PR work
	 * while its agent is not working, and when ("Follow-up due 11:16",
	 * "Reminded 3 times, needs you"), so a person can tell work a loop will
	 * pick up from work that waits on them. Renderable as-is; follows the
	 * status, muted.
	 */
	nextStep?: string;
	/** What {@link nextStep} names: PRs by number ("#11855") with their URLs,
	 * and the sessions that own PRs the card waits on, by id, to open. */
	nextStepLinks?: BoardNextStepLink[];
	/**
	 * How a multi-PR session's live PRs stand when they do not all agree with
	 * the one {@link displayStatus} speaks for: `lead`, when several PRs share
	 * that state, replaces the phrase with its count ("2 awaiting review"), and
	 * `detail` follows it, muted ("1 waiting on #8277"). Absent for a single PR
	 * or when every live PR is in one state.
	 */
	prMix?: { lead?: string; detail: string };
	statusReadiness?: "checking" | "ready" | "unavailable";
	/**
	 * Daemon-confirmed termination fact. `status` can already read "merged"
	 * while the session is still live (the SCM merged before the session
	 * exited), so the finished-card PR progress footer requires this in
	 * addition to `status` before it renders.
	 */
	isTerminated?: boolean;
	provider: string;
	status: SessionStatus;
	statusPresentation?: BoardSessionStatusPresentation;
	/** Paint the plain card surface instead of the status's own tint, such as the terminated red. */
	plainSurface?: boolean;
	title: string;
	trackerIssue?: BoardTrackerIssue;
	updatedAt: string;
	lastUserMessageAt?: string;
};

export type BoardSessionStatusPresentation = {
	className: string;
	indicatorClassName: string;
	label: string;
	tone?: string;
};

export type BoardPullRequestState = "closed" | "open" | "draft" | "merged";

// Display statuses that mean work is still turning, and so earn the spinning
// loader beside the card's status label: the review the PR is waiting on, or an
// AO-driven loop working the PR. Settled phrases ("Mergeable", "Approved",
// "Merged") are deliberately absent — see #4725 and #5081.
const IN_PROGRESS_DISPLAY_STATUSES = new Set<string>([
	"Working",
	"Fixing CI failures",
	"Addressing comments",
	"Reviewing",
	"Retrying review",
]);

export type BoardReviewerPresentation = {
	id: string;
	avatarUrl?: string;
};

export type BoardPullRequestPresentation = {
	commentCount?: number;
	number: number;
	reviewers?: BoardReviewerPresentation[];
	state: BoardPullRequestState;
	url: string;
};

export type BoardTrackerIssue = {
	number: number;
	repo: string;
	url: string;
	/** Stamped by tracker intake, rather than typed at spawn. */
	intake?: boolean;
};

export type BoardPullRequestProgress = Record<BoardPullRequestState, number> & {
	total: number;
};

export type BoardUsagePresentation = {
	accessibleLabel: string;
	compactLabel: string;
};

export type BoardPullRequestLabels = {
	more?: (count: number) => string;
	progress?: (progress: BoardPullRequestProgress) => string;
	short: string;
	showLess?: string;
	states: Record<BoardPullRequestState, string>;
};

export type BoardColumnLabels = {
	columnAria: (label: string) => string;
};

export type SessionsBoardGridViewProps<
	TSession extends BoardSessionPresentation = BoardSessionPresentation,
> = {
	columns: KanbanColumnView[];
	labels: BoardColumnLabels;
	renderSessionCard: (session: TSession) => ReactNode;
	sessions: TSession[];
};

export function SessionsBoardGridView<TSession extends BoardSessionPresentation>({
	columns,
	labels,
	renderSessionCard,
	sessions,
}: SessionsBoardGridViewProps<TSession>) {
	const byColumn = new Map<KanbanColumn, TSession[]>();
	for (const session of sessions) {
		const column = toKanbanColumn(session.kanbanColumn, session.status, session.displayStatus);
		const sessionsForColumn = byColumn.get(column);
		if (sessionsForColumn) sessionsForColumn.push(session);
		else byColumn.set(column, [session]);
	}

	return (
		<div
			// The scrollbar stays visible: lanes past the window's edge need a
			// control a mouse can reach.
			className="board-horizontal-scrollbar h-full overflow-x-auto overflow-y-hidden"
			data-testid="board-horizontal-scroll"
		>
			{/* One row, one equal column per lane, however many lanes there are:
			    a fixed column count wraps the extra lanes onto a second row that
			    halves every lane's height. 16rem per lane before the board scrolls. */}
			<div className="relative grid h-full min-w-[80rem] grid-flow-col auto-cols-fr divide-x divide-border-strong">
				<div
					aria-hidden="true"
					className="pointer-events-none absolute inset-x-0 top-12 z-10 border-t border-border-strong"
				/>
				{columns.map((column) => (
					<BoardColumnView
						column={column}
						key={column.column}
						labels={labels}
						renderSessionCard={renderSessionCard}
						sessions={byColumn.get(column.column) ?? []}
					/>
				))}
			</div>
		</div>
	);
}

function BoardColumnView<TSession extends BoardSessionPresentation>({
	column,
	labels,
	renderSessionCard,
	sessions,
}: {
	column: KanbanColumnView;
	labels: BoardColumnLabels;
	renderSessionCard: (session: TSession) => ReactNode;
	sessions: TSession[];
}) {
	const ordered = [...sessions].sort((left, right) => {
		const attentionPriority =
			Number(boardSessionNeedsAttention(right)) - Number(boardSessionNeedsAttention(left));
		return attentionPriority || right.updatedAt.localeCompare(left.updatedAt);
	});
	return (
		<section
			aria-label={labels.columnAria(column.label)}
			className="flex min-w-0 flex-col overflow-hidden"
			data-testid="board-column"
			data-column={column.column}
		>
			<div className="flex h-12 shrink-0 items-center gap-2.5 px-4" data-telemetry-zone="board.column_header">
				<span
					data-testid="board-column-swatch"
					className="size-[var(--size-swatch)] rounded-full"
					style={{ backgroundColor: column.dot }}
				/>
				<span className={cn("text-xs font-medium", column.titleClassName)}>
					{column.label}
				</span>
				<span className="ml-auto tabular-nums text-xs leading-none text-passive">{ordered.length}</span>
			</div>
			{column.hint ? (
				<p className="-mt-1.5 px-4 text-xs text-passive" data-testid="board-column-hint">
					{column.hint}
				</p>
			) : null}
			<div className="scrollbar-none min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-3" data-telemetry-zone="board.column_body">
				<div className="flex min-h-full flex-col gap-2.5">
					{ordered.map((session) => (
						<Fragment key={session.id}>{renderSessionCard(session)}</Fragment>
					))}
				</div>
			</div>
		</section>
	);
}

/** Something a card's next step names: a PR ("#N") with its URL, or a session
 * by its id, to open in the app. */
export type BoardNextStepLink = { text: string; url?: string; session?: string };

export type SessionCardViewProps = {
		action?: ReactNode;
	/** Latest session artifacts, shown as evidence below the PRs. */
	artifacts?: ReactNode;
	branchAction?: ReactNode;
	branchIcon?: ReactNode;
	branchLabel?: ReactNode;
	/** The dense layout for a grid of many cards (the archive): branch, PRs and
	 * time share one line, with no status footer strip. */
	compact?: boolean;
	error?: string;
	externalLink: ExternalLinkComponent;
	footer?: ReactNode;
	interactive?: boolean;
	labels: {
		formatTime: (timestamp: string) => string;
		intakeIssue: (id: string) => string;
		/** The label of an issue typed at spawn; falls back to intakeIssue. */
		issue?: (id: string) => string;
		pr: BoardPullRequestLabels;
		updatedAt: (timestamp: string) => string;
	};
	onOpen?: () => void;
	/** Opens a session the next step names (the owner of a PR the card waits
	 * on). Returns nothing for one this view cannot open, which then reads as
	 * plain text. */
	openSessionFor?: (sessionId: string) => (() => void) | undefined;
	overlay?: ReactNode;
	prs?: BoardPullRequestPresentation[];
	renderAvatar: (provider: string) => ReactNode;
	/** A static rendering of the card (a hover preview): no attention pulse. */
	still?: boolean;
	renderUsage?: (usage: BoardUsagePresentation) => ReactNode;
	/** Live cost on the machine (memory, CPU while working), shown before
	 * token usage. Grey unless this card is part of the fix for a tight machine. */
	resource?: BoardUsagePresentation & { tone?: "neutral" | "warning" | "critical" };
	/** Set by a list that owns one selection (the archive): the card's fill
	 * follows it instead of its own hover and focus, so only one card is ever
	 * lit, and the card is not a focus target of its own. */
	selected?: boolean;
	session: BoardSessionPresentation;
	/** A short label above the title, such as whose session this is. */
	tag?: ReactNode;
	translate?: ProductUITranslator;
	usage?: BoardUsagePresentation;
};

export function SessionCardView({
	action,
	artifacts,
	branchAction,
	branchIcon,
	branchLabel,
	compact = false,
	error,
	externalLink,
	footer,
	interactive = true,
	labels,
	onOpen,
	openSessionFor,
	overlay,
	prs = [],
	renderAvatar,
	renderUsage = (usage) => <SessionUsageMetricView usage={usage} />,
	resource,
	selected,
	session,
	tag,
	still = false,
	translate,
	usage,
}: SessionCardViewProps) {
	const translateStatus = translate ?? defaultProductUITranslator;
	const badge = getSessionStatusView(session.status, translate);
	const statusPresentation = session.statusPresentation;
	const needsAttention = boardSessionNeedsAttention(session);
	const needsAttentionChip = needsAttention;
	const column = getKanbanColumnView(toKanbanColumn(session.kanbanColumn, session.status, session.displayStatus), translate);
	const statusClassName =
		session.displayStatus === "Closed without merge"
			? "text-status-exited"
			: session.displayStatus === "Merged"
				? "text-status-merged"
				// The daemon's phrase decides; `status` only speaks for a daemon too old
				// to send one (a PR stacked on another session's PR can still read
				// "mergeable" there while the phrase says it waits on its parent).
				: (session.displayStatus ? session.displayStatus === "Mergeable" : session.status === "mergeable")
				? "text-success"
				: (session.statusPresentation?.className ?? column.titleClassName);
	const branch = session.branch ?? "";
	const topic = branchTopic(branch);
	const showBranch = Boolean(branchLabel) || (branch !== "" && !sameLabel(topic, session.title) && !sameLabel(topic, session.id));
	const renderedStatusLabel =
		session.statusReadiness === "checking"
			? translateStatus("session.statusChecking")
			: session.statusReadiness === "unavailable"
				? translateStatus("session.statusUnavailable")
				: (statusPresentation?.label ??
					session.prMix?.lead ??
					(session.displayStatus ? getDisplayStatusLabel(session.displayStatus, translate) : badge.label));
	const statusSpeaks = session.statusReadiness !== "checking" && session.statusReadiness !== "unavailable" && !statusPresentation;
	// What happens next gets its own line on a full card, so a narrow lane
	// does not cut it off the status; the dense archive card keeps it inline.
	const nextStepLine = statusSpeaks && !compact ? session.nextStep : undefined;
	const statusDetail = statusSpeaks
		? [session.prMix?.detail, compact ? session.nextStep : undefined].filter(Boolean).join(" · ") || undefined
		: undefined;
	// Additive summary footer, not a replacement for renderedStatusLabel: it
	// only appears once the daemon confirms the session is actually finished
	// ("terminated", or "merged" with isTerminated true -- a live session can
	// already read "merged" before it exits and gain more PRs).
	const isFinishedForPullRequestProgress =
		session.status === "terminated" ||
		(session.status === "merged" && session.isTerminated === true);
	const pullRequestProgressLabel =
		prs.length > 0 && isFinishedForPullRequestProgress
			? labels.pr.progress?.(countBoardPullRequests(prs))
			: undefined;
	// The loader follows the label: it spins only when the phrase itself names
	// work in progress, so a card never spins beside a settled phrase. Fall back
	// to `status` only for a daemon too old to send `displayStatus`.
	const showStatusLoader =
		session.statusReadiness === "checking" || (session.statusReadiness !== "unavailable" &&
		!needsAttention &&
		(session.displayStatus
			? IN_PROGRESS_DISPLAY_STATUSES.has(session.displayStatus)
			: session.status === "working" || session.status === "review_pending"));

	const listSelection = selected !== undefined;
	const statusLabel = (
		<span
			className={cn(
				"inline-flex min-w-0 max-w-full items-center text-caption font-medium",
				needsAttentionChip
					? "text-status-needs-you"
					: statusClassName,
			)}
			data-kanban-column={statusPresentation ? undefined : column.column}
			data-testid="session-status"
		>
			{/* The span spins, not the SVG, so the spin runs on the compositor. */}
			{showStatusLoader ? <span aria-hidden="true" className="mr-1 block size-icon-xs animate-spin align-middle"><LoaderCircleIcon className="size-full" /></span> : null}
			<span className="min-w-0 truncate" title={statusDetail ? `${renderedStatusLabel} · ${statusDetail}` : undefined}>
				{renderedStatusLabel}
				{statusDetail ? (
					<span className="text-muted-foreground">
						{" · "}
						{linkNextStep(statusDetail, session.nextStepLinks, externalLink, openSessionFor)}
					</span>
				) : null}
			</span>
		</span>
	);
	const metrics = (
		<>
			{resource ? (
				<SessionUsageMetricView
					className={cn(resource.tone === "critical" && "text-destructive", resource.tone === "warning" && "text-warning")}
					data-resource-tone={resource.tone ?? "neutral"}
					data-testid="session-resource"
					usage={resource}
				/>
			) : null}
			{resource ? <span aria-hidden="true" className="text-border-strong">·</span> : null}
			{usage ? renderUsage(usage) : null}
			{usage ? <span aria-hidden="true" className="text-border-strong">·</span> : null}
			<span className="tabular-nums text-muted-foreground" title={labels.updatedAt(session.updatedAt)}>
				{labels.formatTime(session.updatedAt)}
			</span>
		</>
	);
	const [prsExpanded, setPrsExpanded] = useState(false);
	const limitedPrs = limitBoardPullRequests(prs);
	const hasOverflowPrs = limitedPrs.hiddenCount > 0;
	const visiblePrs = prsExpanded || !hasOverflowPrs ? prs : limitedPrs.visible;
	const prGroups = groupBoardPullRequests(visiblePrs).flatMap((group) => {
		const compactGroup = group.prs.filter((pr) => (pr.commentCount ?? 0) === 0);
		const commented = group.prs.filter((pr) => (pr.commentCount ?? 0) > 0);
		return [
			...(compactGroup.length > 0 ? [{ ...group, prs: compactGroup }] : []),
			...commented.map((pr) => ({ ...group, prs: [pr] })),
		];
	}).map((group) => (
		<BoardPullRequestGroup
			externalLink={externalLink}
			group={group}
			key={`${group.state}-${group.prs.map((pr) => pr.url || pr.number).join("-")}`}
			labels={labels.pr}
		/>
	));
	const ExternalLink = externalLink;
	const issueLink = session.trackerIssue ? (
		<ExternalLink
			ariaLabel={(session.trackerIssue.intake ? labels.intakeIssue : (labels.issue ?? labels.intakeIssue))(`${session.trackerIssue.repo}#${session.trackerIssue.number}`)}
			className="inline-flex min-w-0 max-w-full items-center gap-x-2 self-start py-0.5 hover:underline"
			href={session.trackerIssue.url}
			stopPropagation
			telemetryId="board.issue_link"
		>
			<CircleDotIcon className="size-icon-sm shrink-0" />
			<span className="truncate text-xs font-medium text-foreground">#{session.trackerIssue.number}</span>
		</ExternalLink>
	) : null;
	const prOverflowToggle = hasOverflowPrs ? (
		<button
			aria-expanded={prsExpanded}
			className="self-start rounded-sm py-0.5 text-caption text-muted-foreground hover:text-foreground hover:underline"
			data-testid="session-pr-overflow-toggle"
			onClick={(event) => {
				event.stopPropagation();
				setPrsExpanded((current) => !current);
			}}
			type="button"
		>
			{prsExpanded
				? (labels.pr.showLess ?? "Show less")
				: (labels.pr.more ? labels.pr.more(limitedPrs.hiddenCount) : `+${limitedPrs.hiddenCount} more`)}
		</button>
	) : null;
	const branchRow = showBranch ? (
		<>
			{branchIcon ?? <GitBranchIcon aria-hidden="true" className="size-icon-xs shrink-0" />}
			{branchLabel ?? <span className="truncate text-muted-foreground" title={branch}>{topic}</span>}
			{branchAction}
		</>
	) : null;

	return (
		<div
			onClick={interactive ? onOpen : undefined}
			data-pointer-control={interactive ? "" : undefined}
			data-telemetry-id={interactive ? "board.card" : undefined}
			role={interactive || still ? undefined : "listitem"}
			className={cn(
				still
					? // A hover preview: one elevated surface, no outline, no motion.
						"relative w-full rounded-lg bg-popover text-left"
					: listSelection
						? // The list draws the one selection; it switches instantly.
							"group relative w-full rounded-lg border border-border text-left"
						: "group relative w-full rounded-lg border border-border text-left transition-[background-color,box-shadow,transform] duration-fast ease-out",
				!still && ((session.plainSurface ? undefined : badge.cardClassName) ?? "border-border bg-surface"),
				interactive &&
					!listSelection &&
					"hover:bg-interactive-hover focus-within:bg-interactive-hover active:scale-[0.99] has-[button:active]:scale-100 has-[a:active]:scale-100",
				needsAttention &&
					(still
						? "bg-[color-mix(in_srgb,var(--color-status-needs-you)_10%,var(--popover))]"
						: "animate-attention-card-pulse border-status-needs-you bg-[color-mix(in_srgb,var(--color-status-needs-you)_8%,var(--color-surface))]"),
				selected && "border-border-strong bg-interactive-hover",
				// A grid of compact cards lines each row up: every card fills it.
				compact && "h-full",
			)}
			data-selected={selected || undefined}
			data-testid="board-session-card"
			data-session-id={session.id}
		>
			{interactive && onOpen && !listSelection ? (
				<button
					aria-label={session.title}
					className="pointer-events-none absolute inset-0 outline-none"
					type="button"
				/>
			) : null}
			<div className={still ? "px-3 pb-1.5 pt-2.5" : compact ? "px-3 py-2" : "px-3.5 pb-2.5 pt-2.5"}>
				{tag ? (
					<div className="mb-1.5 flex min-w-0" data-testid="board-session-tag">
						{tag}
					</div>
				) : null}
				<div className={cn("flex min-w-0 items-center", still ? "gap-2" : "gap-2.5")}>
					{renderAvatar(session.provider)}
					<div
						className="min-w-0 flex-1 line-clamp-2 overflow-hidden text-balance text-label font-semibold leading-tight tracking-tight text-foreground"
						title={session.title}
					>
						{session.title}
					</div>
					{overlay || action ? (
						<div className="relative z-10 -mr-1 shrink-0 self-center">
							{overlay}
							{action}
						</div>
					) : null}
				</div>
				{compact ? (
					// Every compact card has the same shape: branch and time on one
					// line, then the PRs on their own.
					<div className="mt-1 flex min-w-0 flex-col gap-1 text-caption text-muted-foreground" data-testid="session-card-meta">
						{issueLink}
						<div className="flex min-h-5 min-w-0 items-center gap-2">
							<div className="flex min-w-0 flex-1 items-center gap-1.5 font-sans">{branchRow}</div>
							{/* A long status truncates rather than squeezing out the branch;
							    only the time and metrics keep their full width. */}
							<div className="flex min-w-0 max-w-[70%] items-center justify-end gap-2 whitespace-nowrap">
								{statusLabel}
								<div className="flex shrink-0 items-center gap-2">{metrics}</div>
							</div>
						</div>
						{prGroups.length > 0 ? (
							<div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
								{prGroups}
								{prOverflowToggle}
							</div>
						) : null}
					</div>
				) : showBranch ? (
					<div className={cn("flex min-w-0 items-center gap-1.5 font-sans text-caption text-muted-foreground", still ? "mt-1" : "mt-1.5")}>
						{branchRow}
					</div>
				) : null}
				{compact && pullRequestProgressLabel ? (
					<div
						className="mt-1 min-w-0 truncate text-caption text-muted-foreground"
						data-testid="session-pr-progress"
						title={pullRequestProgressLabel}
					>
						{pullRequestProgressLabel}
					</div>
				) : null}
			</div>
			{!compact && (issueLink || prs.length > 0) && (
				<div className={cn("flex min-w-0 flex-col gap-1.5 pb-1", still ? "px-3" : "px-3.5")}>
					<div className="flex min-w-0 flex-col gap-y-1 font-sans text-caption text-muted-foreground">
						{issueLink}
						{prGroups}
						{prOverflowToggle}
					</div>
				</div>
			)}
			{artifacts ? <div className={cn("relative z-10 min-w-0 pb-2", compact ? "px-3" : "px-3.5")}>{artifacts}</div> : null}
			{compact ? null : (
				<div
					className={cn(
						"grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2",
						still ? "px-3 pb-2.5 pt-1" : "border-t border-border px-3.5 py-2.5",
					)}
				>
					<div className="flex min-w-0 flex-1">
						{statusLabel}
					</div>
					<div className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap text-caption text-muted-foreground">
						{metrics}
					</div>
					{nextStepLine ? (
						<div className="col-span-2 min-w-0 text-caption text-muted-foreground" data-testid="session-next-step">
							{linkNextStep(nextStepLine, session.nextStepLinks, ExternalLink, openSessionFor)}
						</div>
					) : null}
					{pullRequestProgressLabel ? (
						<div
							className="col-span-2 min-w-0 truncate text-caption text-muted-foreground"
							data-testid="session-pr-progress"
							title={pullRequestProgressLabel}
						>
							{pullRequestProgressLabel}
						</div>
					) : null}
				</div>
			)}
			{error ? (
				<div className="border-t border-border px-3.5 py-1.5 text-caption text-destructive" role="alert">
					{error}
				</div>
			) : null}
			{footer}
		</div>
	);
}

// linkPullRequests links each "#N" in text that names a PR with a URL.
/**
 * Links what a next step names: each PR ("#11991") opens externally, each
 * session ("immybot-497") opens in the app. A number ends at a non-digit, so
 * "#1199" never links inside "#11991". Neither click opens the card.
 */
function linkNextStep(
	text: string,
	links: BoardNextStepLink[] | undefined,
	ExternalLink: ExternalLinkComponent,
	openSessionFor?: (sessionId: string) => (() => void) | undefined,
): ReactNode {
	if (!links?.length) {
		return text;
	}
	const byText = new Map(links.map((link) => [link.text, link]));
	const alternatives = [...byText.keys()]
		.sort((a, b) => b.length - a.length)
		.map((linkText) => linkText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + (linkText.startsWith("#") ? "(?!\\d)" : ""));
	return text.split(new RegExp(`(${alternatives.join("|")})`)).map((part, index) => {
		const link = byText.get(part);
		if (link?.url) {
			return (
				<ExternalLink key={index} className="underline-offset-2 hover:underline" href={link.url} stopPropagation telemetryId="board.pr_link">
					{part}
				</ExternalLink>
			);
		}
		const open = link?.session ? openSessionFor?.(link.session) : undefined;
		return open ? (
			<button
				key={index}
				className="rounded-sm underline-offset-2 hover:text-foreground hover:underline"
				data-telemetry-id="board.session_link"
				data-testid="board-next-step-session"
				onClick={(event) => {
					event.stopPropagation();
					open();
				}}
				type="button"
			>
				{part}
			</button>
		) : (
			part
		);
	});
}

function boardSessionNeedsAttention(session: BoardSessionPresentation): boolean {
	if (session.statusReadiness && session.statusReadiness !== "ready") return false;
	if (session.statusPresentation) return false;
	switch (session.displayStatus) {
		case "Blocked":
		case "Needs input":
		case "CI failing":
		case "Merge conflicts":
		case "Changes requested":
			return true;
		case undefined:
			return (
				attentionZone(session.status) === "action" || session.activity?.state === "blocked"
			);
		default:
			return false;
	}
}

export const SessionUsageMetricView = forwardRef<
	HTMLSpanElement,
	{ usage: BoardUsagePresentation } & HTMLAttributes<HTMLSpanElement>
>(({ className, usage, ...props }, ref) => (
	<span
		{...props}
		className={cn(
			"inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-sans text-caption text-muted-foreground",
			className,
		)}
		ref={ref}
	>
		{/* aria-label on a generic span is not reliably exposed, so the full
		    label is real text placed off-screen and the compact form is hidden
		    from assistive technology rather than read out twice. */}
		<span className="sr-only">{usage.accessibleLabel}</span>
		<span aria-hidden="true">{usage.compactLabel}</span>
	</span>
));
SessionUsageMetricView.displayName = "SessionUsageMetricView";

type BoardPullRequestGroupModel = {
	prs: BoardPullRequestPresentation[];
	state: BoardPullRequestState;
};

function BoardPullRequestGroup({
	externalLink: ExternalLink,
	group,
	labels,
}: {
	externalLink: ExternalLinkComponent;
	group: BoardPullRequestGroupModel;
	labels: BoardPullRequestLabels;
}) {
	const statusLabel = labels.states[group.state];
	const linkClassName = "pr-link hover:underline";
	return (
		// Wraps so a session with several PRs of one state stays inside the card
		// instead of shrinking its gaps away and spilling past the edge.
		<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
			{group.prs.map((pr) => {
				const hasComments = (pr.commentCount ?? 0) > 0;
				return (
					<Fragment key={pr.url || pr.number}>
						<ExternalLink
							ariaLabel={`PR #${pr.number} ${statusLabel}`}
							// `shrink-0` keeps wrapping the only way a crowded row can resolve:
							// without it the row squeezes entries into each other, and the
							// number below — which has no box of its own to be clipped by —
							// paints straight over its neighbour and past the card's edge.
							// `max-w-full` is the floor for the one case wrapping cannot fix,
							// a single entry wider than the row, which truncates instead.
							className={cn(
								"inline-flex min-w-0 max-w-full shrink-0 items-center gap-x-2 py-0.5",
								linkClassName,
							)}
							href={pr.url}
							stopPropagation
							telemetryId="board.pr_link"
						>
			<PullRequestLifecycleIcon state={group.state} />
			<span className="sr-only">{labels.short}</span>
			<span className="truncate font-sans text-xs font-medium text-foreground">#{pr.number}</span>
			<span className="sr-only">{statusLabel}</span>
			{hasComments ? (
				<div className="-ml-0.5 flex shrink-0 items-center pl-1">
					{(pr.reviewers ?? [])
						.slice(0, 3)
						.map((reviewer, index) => (
							<UserAvatar
								className={cn("size-5 rounded-full border-2 border-surface object-cover ring-1 ring-border", index > 0 && "-ml-1.5")}
								imageUrl={reviewer.avatarUrl}
								key={`${reviewer.id}-${index}`}
								name={reviewer.id}
							/>
						))}
				</div>
			) : null}
						</ExternalLink>
						{hasComments ? (
							<ExternalLink
								ariaLabel={`${pr.commentCount} comments on PR #${pr.number}`}
								className={cn("ml-auto inline-flex shrink-0 items-center gap-1 text-xs tabular-nums text-muted-foreground", linkClassName)}
								href={pr.url}
								section="comments"
								stopPropagation
								telemetryId="board.pr_comments"
							>
								<MessageSquareIcon aria-hidden="true" className="size-icon-xs" />
								{pr.commentCount}
							</ExternalLink>
						) : null}
					</Fragment>
				);
			})}
		</div>
	);
}

function PullRequestLifecycleIcon({ state }: { state: BoardPullRequestState }) {
	const className = cn("size-icon-sm shrink-0", lifecycleClassName(state));
	return <GitPullRequestIcon aria-hidden="true" className={className} />;
}

export const BOARD_MERGED_PR_LIMIT = 3;
export const BOARD_TOTAL_PR_LIMIT = 6;

export type LimitedBoardPullRequests<T extends { state: BoardPullRequestState }> = {
	hiddenCount: number;
	visible: T[];
};

/**
 * Caps how many pull requests a session card shows at once so long-lived
 * sessions with many merged or stacked PRs do not take over the card.
 * Actionable PRs (open, draft) keep priority; settled PRs (merged, closed)
 * are capped independently and keep their most recent entries.
 */
export function limitBoardPullRequests<T extends { state: BoardPullRequestState }>(
	prs: readonly T[],
	options: { mergedLimit?: number; totalLimit?: number } = {},
): LimitedBoardPullRequests<T> {
	const mergedLimit = Math.max(0, options.mergedLimit ?? BOARD_MERGED_PR_LIMIT);
	const totalLimit = Math.max(0, options.totalLimit ?? BOARD_TOTAL_PR_LIMIT);

	const open: T[] = [];
	const draft: T[] = [];
	const merged: T[] = [];
	const closed: T[] = [];
	for (const pr of prs) {
		switch (pr.state) {
			case "open":
				open.push(pr);
				break;
			case "draft":
				draft.push(pr);
				break;
			case "merged":
				merged.push(pr);
				break;
			case "closed":
				closed.push(pr);
				break;
		}
	}

	if (prs.length <= totalLimit && merged.length + closed.length <= mergedLimit) {
		return { hiddenCount: 0, visible: [...prs] };
	}

	let remaining = totalLimit;
	const visibleOpen = open.slice(0, remaining);
	remaining -= visibleOpen.length;

	const visibleDraft = draft.slice(0, remaining);
	remaining -= visibleDraft.length;

	let settledBudget = Math.min(mergedLimit, remaining);
	const mergedTake = Math.min(merged.length, settledBudget);
	const visibleMerged = mergedTake > 0 ? merged.slice(-mergedTake) : [];
	settledBudget -= visibleMerged.length;

	const closedTake = Math.min(closed.length, settledBudget);
	const visibleClosed = closedTake > 0 ? closed.slice(-closedTake) : [];

	const visible = [...visibleOpen, ...visibleDraft, ...visibleMerged, ...visibleClosed];
	return {
		hiddenCount: prs.length - visible.length,
		visible,
	};
}

export function groupBoardPullRequests(
	prs: BoardPullRequestPresentation[],
): BoardPullRequestGroupModel[] {
	const groups = new Map<BoardPullRequestState, BoardPullRequestGroupModel>();
	for (const pr of prs) {
		const group = groups.get(pr.state);
		if (group) group.prs.push(pr);
		else groups.set(pr.state, { state: pr.state, prs: [pr] });
	}
	return Array.from(groups.values());
}

function countBoardPullRequests(prs: BoardPullRequestPresentation[]): BoardPullRequestProgress {
	const progress: BoardPullRequestProgress = {
		closed: 0,
		draft: 0,
		merged: 0,
		open: 0,
		total: prs.length,
	};
	for (const pr of prs) progress[pr.state] += 1;
	return progress;
}

function lifecycleClassName(state: BoardPullRequestState): string {
	switch (state) {
		case "draft":
			return "text-passive";
		case "merged":
			return "text-status-merged";
		case "closed":
			return "text-error";
		case "open":
			return "text-success";
	}
}

function sameLabel(a: string, b: string): boolean {
	const normalize = (value: string) =>
		value
			.toLowerCase()
			.replace(/^(feat|fix|chore|refactor|session)\//, "")
			.replace(/[^a-z0-9]+/g, "");
	return normalize(a) === normalize(b);
}

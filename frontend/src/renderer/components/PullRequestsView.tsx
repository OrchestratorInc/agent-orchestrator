import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { formatTimeCompact } from "../lib/format-time";
import { handleTabListKeyDown } from "../lib/terminal-tabs";
import { countPullRequestsByState, PULL_REQUEST_STATES, type PullRequestListRow, sessionPullRequestRows } from "../lib/pull-requests-list";
import { cn } from "../lib/utils";
import type { PRState, WorkspaceSession } from "../types/workspace";
import { EmptyState } from "./EmptyState";
import { prStateIcon } from "./PRPills";
import { Pressable } from "./ui/pressable";

type PullRequestFilter = PRState | "all";

const PULL_REQUEST_FILTERS: readonly PullRequestFilter[] = ["all", ...PULL_REQUEST_STATES];

export function SessionPullRequestsList({ session, prs, onOpen }: { session: WorkspaceSession; prs: readonly SessionPRSummary[]; onOpen: (url: string) => void }) {
	const rows = useMemo(() => sessionPullRequestRows(session, prs), [prs, session]);
	return <PullRequestsTabs onOpen={(row) => onOpen(row.pr.url)} rows={rows} />;
}

function PullRequestsTabs({ rows, onOpen }: { rows: readonly PullRequestListRow[]; onOpen: (row: PullRequestListRow) => void }) {
	const { t } = useTranslation();
	const counts = useMemo(() => ({ all: rows.length, ...countPullRequestsByState(rows) }), [rows]);
	const [status, setStatus] = useState<PullRequestFilter>("all");
	const shown = useMemo(() => (status === "all" ? rows : rows.filter((row) => row.pr.state === status)), [rows, status]);
	const tabsId = useId();
	const tabId = (state: PullRequestFilter) => `${tabsId}-tab-${state}`;
	const panelId = `${tabsId}-panel`;
	const tabLabels: Record<PullRequestFilter, string> = {
		all: t("pullRequests.tab.all"),
		open: t("pullRequests.tab.open"),
		draft: t("pullRequests.tab.draft"),
		merged: t("pullRequests.tab.merged"),
		closed: t("pullRequests.tab.closed"),
	};
	const empty: Partial<Record<PullRequestFilter, string>> = {
		open: t("pullRequests.empty.open"),
		draft: t("pullRequests.empty.draft"),
		merged: t("pullRequests.empty.merged"),
		closed: t("pullRequests.empty.closed"),
	};
	return (
		<section aria-label={t("pullRequests.list")} className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
			<div className="flex min-h-control-md shrink-0 items-center gap-1 px-2 pt-2">
				<div aria-label={t("pullRequests.tabs")} className="flex flex-wrap items-center gap-1" onKeyDown={handleTabListKeyDown} role="tablist">
					{PULL_REQUEST_FILTERS.map((state) => (
						<Pressable
							aria-controls={panelId}
							aria-selected={status === state}
							className="inline-flex h-control-md items-center gap-1.5 rounded-md px-2.5 text-xs text-muted-foreground transition-none hover:bg-interactive-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 data-[active=true]:bg-interactive-active data-[active=true]:text-foreground"
							data-active={status === state}
							data-pull-requests-tab={state}
							id={tabId(state)}
							key={state}
							onClick={() => setStatus(state)}
							role="tab"
							tabIndex={status === state ? 0 : -1}
						>
							{tabLabels[state]}
							{counts[state] > 0 ? <span className="tabular-nums text-muted-foreground">{counts[state]}</span> : null}
						</Pressable>
					))}
				</div>
			</div>
			<div aria-labelledby={tabId(status)} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-1.5 pt-2 pb-4" id={panelId} role="tabpanel">
				{shown.length === 0 ? (
					rows.length === 0 && (status === "all" || status === "open") ? (
						// No pull requests at all gets Ruto; a filter that hides some keeps the plain line.
						<EmptyState
							className="flex-1 justify-center px-3 pb-empty-offset-y"
							data-pull-requests-empty=""
							description={t("pullRequests.emptyState.description")}
							scene="pullRequests"
							size="panel"
							title={t("pullRequests.emptyState.title")}
						/>
					) : (
						<p className="mx-auto flex max-w-xs flex-1 items-center justify-center px-3 pb-empty-offset-y text-center text-control text-muted-foreground" data-pull-requests-empty="">{empty[status]}</p>
					)
				) : (
					<ul className="flex flex-col gap-0.5" role="list">
						{shown.map((row) => (
							<li key={row.key}>
								<PullRequestRow onOpen={() => onOpen(row)} row={row} />
							</li>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}

function PullRequestRow({ row, onOpen }: { row: PullRequestListRow; onOpen: () => void }) {
	const { t } = useTranslation();
	const { pr } = row;
	const state = prStateIcon[pr.state];
	const Icon = state.icon;
	const inFlight = pr.state === "open" || pr.state === "draft";
	const blockers = inFlight
		? [
			pr.ci === "failing" ? t("pr.card.checksFailing") : undefined,
			pr.mergeability === "conflicting" ? t("pr.card.mergeConflict") : undefined,
			pr.review === "changes_requested" ? t("pr.review.changesRequested") : undefined,
		].filter((label): label is string => label !== undefined)
		: [];
	const number = t("pr.others.short", { number: pr.number });
	const stateLabel: Record<PRState, string> = {
		open: t("pullRequests.tab.open"),
		draft: t("pullRequests.tab.draft"),
		merged: t("pullRequests.tab.merged"),
		closed: t("pullRequests.tab.closed"),
	};
	return (
		<Pressable
			className="group grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-0.5 rounded-lg px-2 py-2 transition-none hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
			data-pull-request-row={row.key}
			data-testid="pull-request-list-row"
			data-pr-state={pr.state}
			onClick={onOpen}
		>
			<Icon aria-hidden="true" className={cn("mt-0.5 size-icon-md shrink-0", state.className)} />
			<span className="sr-only" data-pull-request-state-label="">{stateLabel[pr.state]}</span>
			<span className="flex min-w-0 items-baseline gap-1.5">
				<span className="truncate text-control text-foreground">{row.title}</span>
			</span>
			<time className="text-caption tabular-nums text-muted-foreground" dateTime={pr.updatedAt}>{formatTimeCompact(pr.updatedAt)}</time>
			<span className="col-start-2 col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
				<span className="truncate tabular-nums" data-pull-request-ref="">{row.repository ? `${row.repository} ${number}` : number}</span>
				{blockers.map((label) => (
					<span className="rounded-full bg-raised px-1.5 py-px text-foreground" data-pull-request-blocker="" key={label}>{label}</span>
				))}
			</span>
		</Pressable>
	);
}

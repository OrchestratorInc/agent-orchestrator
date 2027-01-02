import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Filter, GitPullRequest } from "@/components/app-icons";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { formatTimeCompact } from "../lib/format-time";
import { LOCAL_HOST } from "../lib/hosts";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { useShellMaybe } from "../lib/shell-context";
import { handleTabListKeyDown } from "../lib/terminal-tabs";
import { collectPullRequests, countPullRequestsByState, PULL_REQUEST_STATES, type PullRequestListRow, sessionPullRequestRows } from "../lib/pull-requests-list";
import { cn } from "../lib/utils";
import type { PRState, WorkspaceSession } from "../types/workspace";
import { EmptyState } from "./EmptyState";
import { PullRequestContextMenu } from "./PullRequestContextMenu";
import { PageTopbar, PageTopbarTitle } from "./PageTopbar";
import { FilterChip, ToolbarSearch } from "./PageToolbar";
import { prStateIcon } from "./PRPills";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Pressable } from "./ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

type PullRequestFilter = PRState | "all";

const PULL_REQUEST_FILTERS: readonly PullRequestFilter[] = ["all", ...PULL_REQUEST_STATES];

export function PullRequestsView() {
	const { t } = useTranslation();
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background" data-testid="pull-requests-view">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<GitPullRequest className="size-icon-sm" aria-hidden="true" />}>{t("pullRequests.title")}</PageTopbarTitle>} />
			<PullRequestsList />
		</div>
	);
}

function PullRequestsList() {
	const workspaceQuery = useWorkspaceQuery();
	const remoteHosts = useShellMaybe()?.remoteHosts;
	const remoteHostIds = useMemo(() => remoteHosts?.map((host) => host.hostId), [remoteHosts]);
	const remote = useRemoteWorkspaces({ cachedHostIds: remoteHostIds });
	const rows = useMemo(() => {
		const hostLabels = new Map((remoteHosts ?? []).map((host) => [host.hostId, host.label]));
		return collectPullRequests([...(workspaceQuery.data ?? []), ...remote.data]).map((row) => {
			const hostLabel = row.hostId && hostLabels.get(row.hostId);
			return hostLabel && row.projectName ? { ...row, projectName: `${row.projectName} · ${hostLabel}` } : row;
		});
	}, [remote.data, remoteHosts, workspaceQuery.data]);
	const openSession = useNavigateToSession();
	return (
		<PullRequestsTabs
			compact={false}
			onOpen={(row) => {
				if (row.sessionId) openSession(row.projectId, row.sessionId, row.hostId ?? LOCAL_HOST);
			}}
			rows={rows}
		/>
	);
}

export function SessionPullRequestsList({ session, prs, onOpen }: { session: WorkspaceSession; prs: readonly SessionPRSummary[]; onOpen: (url: string) => void }) {
	const rows = useMemo(() => sessionPullRequestRows(session, prs), [prs, session]);
	return <PullRequestsTabs onOpen={(row) => onOpen(row.pr.url)} rows={rows} session={session} />;
}

function PullRequestsTabs({ rows, compact = true, onOpen, session }: { rows: readonly PullRequestListRow[]; compact?: boolean; onOpen: (row: PullRequestListRow) => void; session?: WorkspaceSession }) {
	const { t } = useTranslation();
	const [query, setQuery] = useState("");
	const [projectId, setProjectId] = useState("");
	const projectOptions = useMemo(() => [...new Map(rows.flatMap((row) => (row.projectId ? [[projectKey(row), { id: projectKey(row), name: row.projectName ?? row.projectId }] as const] : []))).values()], [rows]);
	const projectFilterName = projectOptions.find((option) => option.id === projectId)?.name ?? projectId;
	const inProject = useMemo(() => (projectId ? rows.filter((row) => projectKey(row) === projectId) : rows), [projectId, rows]);
	const needle = query.trim().toLocaleLowerCase();
	const matched = useMemo(() => (needle ? inProject.filter((row) => `${row.title} ${row.projectName ?? ""} ${row.repository ?? ""} #${row.pr.number}`.toLocaleLowerCase().includes(needle)) : inProject), [inProject, needle]);
	const counts = useMemo(() => ({ all: matched.length, ...countPullRequestsByState(matched) }), [matched]);
	const [status, setStatus] = useState<PullRequestFilter>("all");
	const shown = useMemo(() => (status === "all" ? matched : matched.filter((row) => row.pr.state === status)), [matched, status]);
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
			<div className={cn("flex min-h-control-md shrink-0 items-center gap-1", compact ? "px-2 pt-2" : "pt-3 pr-4 pl-(--space-4_5)")}>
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
				{!compact && rows.length > 0 ? (
					<div className="ms-auto flex shrink-0 items-center gap-0.5">
						<ToolbarSearch label={t("pullRequests.search")} query={query} onQueryChange={setQuery} />
						{projectOptions.length > 1 ? (
							<DropdownMenu>
								<Tooltip>
									<TooltipTrigger asChild>
										<DropdownMenuTrigger asChild>
											<Button type="button" size="icon-sm" variant="quiet" aria-label={t("pullRequests.filter.label")} data-active={projectId ? "true" : undefined}>
												<Filter aria-hidden="true" className="size-icon-sm" />
											</Button>
										</DropdownMenuTrigger>
									</TooltipTrigger>
									<TooltipContent side="bottom">{t("pullRequests.filter.label")}</TooltipContent>
								</Tooltip>
								<DropdownMenuContent align="end" className="max-h-96 min-w-52 overflow-y-auto" data-browser-native-overlay="true">
									<DropdownMenuLabel>{t("pullRequests.filter.project")}</DropdownMenuLabel>
									<DropdownMenuRadioGroup value={projectId} onValueChange={setProjectId}>
										<DropdownMenuRadioItem value="">{t("pullRequests.filter.allProjects")}</DropdownMenuRadioItem>
										{projectOptions.map((option) => <DropdownMenuRadioItem key={option.id} value={option.id}><span className="truncate">{option.name}</span></DropdownMenuRadioItem>)}
									</DropdownMenuRadioGroup>
								</DropdownMenuContent>
							</DropdownMenu>
						) : null}
					</div>
				) : null}
			</div>
			{!compact && projectId ? (
				<div className="flex shrink-0 flex-wrap items-center gap-1.5 pt-2 pr-4 pl-(--space-4_5)">
					<FilterChip
						label={t("pullRequests.filter.project")}
						value={projectFilterName}
						removeLabel={t("pullRequests.filter.remove", { filter: `${t("pullRequests.filter.project")}: ${projectFilterName}` })}
						onRemove={() => setProjectId("")}
					/>
				</div>
			) : null}
			<div aria-labelledby={tabId(status)} className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto pt-2 pb-4", compact ? "px-1.5" : "px-2")} id={panelId} role="tabpanel">
				{shown.length === 0 ? (
					rows.length === 0 && (status === "all" || status === "open") ? (
						// No pull requests at all gets Ruto; a filter that hides some keeps the plain line.
						<EmptyState
							className="flex-1 justify-center px-3 pb-empty-offset-y"
							data-pull-requests-empty=""
							description={t("pullRequests.emptyState.description")}
							scene="pullRequests"
							size={compact ? "panel" : "page"}
							title={t("pullRequests.emptyState.title")}
						/>
					) : (
						<p className="mx-auto flex max-w-xs flex-1 items-center justify-center px-3 pb-empty-offset-y text-center text-control text-muted-foreground" data-pull-requests-empty="">{needle ? t("pullRequests.noMatches") : (empty[status] ?? t("pullRequests.noMatches"))}</p>
					)
				) : (
					<ul className="flex flex-col gap-0.5" role="list">
						{shown.map((row) => (
							<li key={row.key}>
								<PullRequestRow compact={compact} onOpen={() => onOpen(row)} row={row} session={session} />
							</li>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}

function projectKey(row: PullRequestListRow): string {
	return row.hostId ? `${row.hostId}/${row.projectId ?? ""}` : (row.projectId ?? "");
}

function PullRequestRow({ row, compact, onOpen, session }: { row: PullRequestListRow; compact: boolean; onOpen: () => void; session?: WorkspaceSession }) {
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
		<PullRequestContextMenu hostId={row.hostId} onOpen={onOpen} ownerId={row.sessionId} session={session} url={pr.url}>
		<Pressable
			className={cn(
				"group grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-y-0.5 rounded-lg transition-none hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
				compact ? "gap-x-2 px-2 py-2" : "gap-x-3 px-3 py-2.5",
			)}
			data-pull-request-row={row.key}
			data-testid="pull-request-list-row"
			data-pr-state={pr.state}
			onClick={onOpen}
		>
			<Icon aria-hidden="true" className={cn("mt-0.5 size-icon-md shrink-0", state.className)} />
			<span className="sr-only" data-pull-request-state-label="">{stateLabel[pr.state]}</span>
			<span className="flex min-w-0 items-baseline gap-1.5">
				<span className="truncate text-control text-foreground">{row.title}</span>
				{!compact && row.projectName && row.projectName !== row.title ? <span className="shrink-0 truncate text-caption text-muted-foreground" data-pull-request-project="">{row.projectName}</span> : null}
			</span>
			<time className="text-caption tabular-nums text-muted-foreground" dateTime={pr.updatedAt}>{formatTimeCompact(pr.updatedAt)}</time>
			<span className="col-start-2 col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
				<span className="truncate tabular-nums" data-pull-request-ref="">{row.repository ? `${row.repository} ${number}` : number}</span>
				{blockers.map((label) => (
					<span className="rounded-full bg-raised px-1.5 py-px text-foreground" data-pull-request-blocker="" key={label}>{label}</span>
				))}
			</span>
		</Pressable>
		</PullRequestContextMenu>
	);
}

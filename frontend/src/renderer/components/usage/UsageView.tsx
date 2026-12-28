import { ChevronLeft, ChevronRight, Filter, Gauge, RefreshCw } from "@/components/app-icons";
import { ScrollArea } from "radix-ui";
import { hashKey, isCancelledError, useIsFetching, useMutation, useMutationState, useQueryClient, type MutationState, type QueryKey } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { agentAccountsQueryKey, useAgentAccountActions, useAgentAccounts } from "../../hooks/useAgentAccounts";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { cloudAgentAccountLimitsQueryKey, useCloudAgentAccountActions, useCloudAgentAccountLimits, useCloudAgentAccounts } from "../../hooks/useCloudAgentAccounts";
import { useNow } from "../../hooks/useNow";
import { cloudBillingQueryKey } from "../../hooks/useCloudBilling";
import { cloudDailyUsageQueryKey, useCloudPlanUsageAvailable } from "../../hooks/useCloudDailyUsage";
import { useCloudTokenUsage, useCloudTokenUsageAvailable } from "../../hooks/useCloudTokenUsage";
import { useUsageReport } from "../../hooks/useUsageReport";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { groupAccounts } from "../../lib/usage-limits";
import { formatRange } from "../../lib/usage-format";
import type { UsageUnit } from "../../lib/usage-report";
import { cn } from "../../lib/utils";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID } from "../../types/workspace";
import { SettingsOptionMenu } from "../settings/SettingsOptionMenu";
import { EmptyState } from "../EmptyState";
import { PageTopbar, PageTopbarTitle } from "../PageTopbar";
import { FilterChip } from "../PageToolbar";
import { Button } from "../ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { CloudPlanUsage } from "./CloudPlanUsage";
import { CloudTokenUsage } from "./CloudTokenUsage";
import { CloudUsageLimits, groupCloudLimitAccounts } from "./CloudUsageLimits";
import { UsageLimits } from "./UsageLimits";
import { UsageNudge } from "../nudges/Nudges";
import { UsageSkeleton } from "./UsageSkeleton";
import { UsageSpend } from "./UsageSpend";

/** Limits and Spend in both scopes; AO Cloud (the org's plan usage) in Cloud only. */
export type UsageTab = "limits" | "spend" | "aoCloud";
const LOCAL_VIEWS: UsageTab[] = ["limits", "spend"];
/** Where the sessions ran: this computer (the daemon's report) or AO Cloud. */
export type UsageScope = "local" | "cloud";
const SCOPES: UsageScope[] = ["local", "cloud"];
const ALL_PROJECTS = "all";
const DEFAULT_DAYS = 7;
const PERIODS = [
	{ days: 1, label: "usage.period.day" },
	{ days: 7, label: "usage.period.week" },
	{ days: 30, label: "usage.period.month" },
	{ days: 90, label: "usage.period.quarter" },
] as const;

type ReadingTimes = Map<string, string | undefined>;
type LimitSnapshot = {
	owner: string;
	orgId?: string;
	viewId: string;
	generation: number;
	accountsKnown: boolean;
	times: ReadingTimes;
};

// Cache polls advance dataUpdatedAt even when nothing changed. Subscriptions
// covered by the request need a newer reading or their first one.
function readingsSuperseded({ times: before, accountsKnown }: LimitSnapshot, current: ReadingTimes) {
	for (const [id, at] of current) {
		// A new subscription must not inherit another account's failure.
		if (accountsKnown && !before.has(id)) continue;
		const observed = Date.parse(at ?? "");
		const previous = before.get(id);
		if (!Number.isFinite(observed) || (previous && observed <= Date.parse(previous))) return false;
	}
	// Removing the last subscription retires its failure. A refresh that
	// started with no accounts can still fail before discovering any.
	return current.size > 0 || before.size > 0;
}

function useLimitRefresh(
	key: QueryKey,
	refresh: () => Promise<unknown>,
	accountsKnown: boolean,
	readingTimes: () => ReadingTimes,
	orgId?: string,
) {
	const client = useQueryClient();
	const viewId = useId();
	const owner = hashKey(key);
	const mutationKey = useMemo(() => ["usage-refresh", owner], [owner]);
	const generation = useRef(0);
	useEffect(() => () => { generation.current++; }, [owner]);
	const mutation = useMutation({
		mutationKey,
		mutationFn: async (snapshot: LimitSnapshot) => {
			try {
				// An unmounted caller can return normally after discarding the
				// response. Local can also return the accounts it actually wrote.
				const result = await refresh();
				return result !== undefined || snapshot.generation === generation.current;
			} catch (error) {
				if (isCancelledError(error)) return false;
				// This page handles the rejection inline. Mark our own error as
				// expected for the renderer reporter without changing a shared error.
				const message = error instanceof Error ? error.message : String(error);
				throw Object.assign(new Error(message), { expected: true });
			}
		},
	});
	// The vendor request is shared across organizations for a given user.
	// Only a confirmed outcome in this org replaces its earlier warning.
	const settled = useMutationState<MutationState<boolean, Error, LimitSnapshot>>({
		filters: { mutationKey, exact: true },
	}).findLast((state) => state.variables?.orgId === orgId && (state.error || state.data === true));
	const snapshot = settled?.variables;
	// Respect the observer reset on a sign-in change within the same view.
	const active = snapshot?.owner === owner && (snapshot.viewId !== viewId || mutation.variables?.owner === owner);
	const failure = active && settled?.error;
	const recovered = Boolean(failure && accountsKnown && readingsSuperseded(snapshot, readingTimes()));
	useEffect(() => {
		if (!recovered) return;
		// Once recovered, adding another unread account must not revive this
		// error. Retire only this page's attempts through the recovered one.
		const cache = client.getMutationCache();
		const attempts = cache.findAll({ mutationKey, exact: true })
			.filter((attempt) => (attempt.state.variables as LimitSnapshot | undefined)?.orgId === orgId);
		const index = attempts.findIndex((attempt) => attempt.state.variables === snapshot);
		for (const attempt of attempts.slice(0, index + 1)) cache.remove(attempt);
	}, [client, mutationKey, orgId, recovered, snapshot]);
	return {
		start: () => mutation.mutate({ owner, orgId, viewId, generation: generation.current, accountsKnown, times: readingTimes() }),
		pending: mutation.variables?.owner === owner && mutation.isPending,
		error: failure && !recovered ? failure : null,
	};
}

export function UsageView({ initialScope, initialView = "limits" }: { initialScope?: UsageScope; initialView?: UsageTab } = {}) {
	const { t, i18n } = useTranslation();
	const [tab, setTab] = useState<UsageTab>(initialView);
	const [selectedScope, setScope] = useState<UsageScope>(initialScope ?? (initialView === "aoCloud" ? "cloud" : "local"));
	const [unit, setUnit] = useState<UsageUnit>("cost");
	const [days, setDays] = useState(DEFAULT_DAYS);
	const [offset, setOffset] = useState(0);
	const [projectFilter, setProjectFilter] = useState(ALL_PROJECTS);
	const now = useNow(30_000);
	const queryClient = useQueryClient();
	// Cloud has the views Local has, Spend (token usage) and Limits (the plan
	// limits of its subscription logins), where the control plane keeps agent
	// accounts, and AO Cloud (the org's plan usage) where it bills self-serve.
	const tokenUsageAvailable = useCloudTokenUsageAvailable();
	const planUsageAvailable = useCloudPlanUsageAvailable();
	const cloudAvailable = tokenUsageAvailable || planUsageAvailable;
	const scope: UsageScope = cloudAvailable ? selectedScope : "local";
	const isCloud = scope === "cloud";
	const views: UsageTab[] = isCloud
		? [...(tokenUsageAvailable ? (["limits", "spend"] as const) : []), ...(planUsageAvailable ? (["aoCloud"] as const) : [])]
		: LOCAL_VIEWS;
	// A view the other scope lacks (AO Cloud, in Local) falls back to its first.
	const view: UsageTab = views.includes(tab) ? tab : views[0] ?? "limits";
	const cloudSpend = isCloud && view === "spend";
	const cloudLimitsView = isCloud && view === "limits";
	const cloudPlan = isCloud && view === "aoCloud";
	const cloudUsage = useCloudTokenUsage(days, offset, cloudSpend, now);

	const workspaces = useWorkspaceQuery({ includeCloud: false }).data;
	const projects = useMemo(
		() => (workspaces ?? []).filter((workspace) => !workspace.hostId && workspace.kind !== CLOUD_PROJECT_KIND),
		[workspaces],
	);
	const projectNames = useMemo(
		() => new Map(projects.map((project) => [project.id, project.id === STANDALONE_WORKSPACE_ID ? t("standalone.workspaceName") : project.name])),
		[projects, t],
	);
	const filterProjects = useMemo(() => projects.filter((project) => project.id !== STANDALONE_WORKSPACE_ID), [projects]);
	const localSpend = !isCloud && view === "spend";
	const report = useUsageReport(days, offset, projectFilter === ALL_PROJECTS ? undefined : projectFilter, localSpend);
	const localLimits = !isCloud && view === "limits";
	const accounts = useAgentAccounts(localLimits);
	const accountActions = useAgentAccountActions();
	const showPeriod = view === "spend";
	const periodChosen = days !== DEFAULT_DAYS || offset !== 0;
	// AO Cloud's subscription logins and their plan limits: Cloud's Limits view.
	const cloudAccounts = useCloudAgentAccounts(cloudLimitsView);
	const cloudLimits = useCloudAgentAccountLimits(cloudLimitsView);
	const cloudActions = useCloudAgentAccountActions();

	const { baseUrl, userId } = useCloudCp(false);
	const { org } = useCloudOrg(false);
	const localRefresh = useLimitRefresh(agentAccountsQueryKey, accountActions.refresh, accounts.data !== undefined, () => {
		const times: ReadingTimes = new Map();
		for (const group of groupAccounts(accounts.data ?? [])) {
			for (const account of group.accounts) {
				// Signed-out CLI rows stay visible but the daemon skips their limits.
				if (account.device && account.signedIn === false && !account.refreshing) continue;
				times.set(account.id, account.limits?.fetchedAt);
			}
		}
		return times;
	});
	const cloudRefreshKey = cloudAgentAccountLimitsQueryKey(baseUrl, userId);
	const cloudRefresh = useLimitRefresh(cloudRefreshKey, cloudActions.refreshLimits, cloudAccounts.data !== undefined, () => {
		const readings = new Map(cloudLimits.data?.map((reading) => [reading.accountId, reading.observedAt]));
		// Accounts may reload independently after a failed refresh. Keep cached
		// timestamps until we know which subscriptions are still present.
		if (!cloudAccounts.data) return readings;
		const times: ReadingTimes = new Map();
		for (const group of groupCloudLimitAccounts(cloudAccounts.data)) {
			for (const account of group.accounts) {
				if (account.validationState === "invalid") continue;
				times.set(account.id, readings.get(account.id));
			}
		}
		return times;
	}, org?.id);
	const billingFetching = useIsFetching({ queryKey: cloudBillingQueryKey });
	const dailyFetching = useIsFetching({ queryKey: cloudDailyUsageQueryKey });
	const limitRefresh = isCloud ? cloudRefresh : localRefresh;
	const spend = isCloud ? cloudUsage : report;
	const refresh = () => {
		if (cloudPlan) {
			void queryClient.invalidateQueries({ queryKey: cloudBillingQueryKey }, { cancelRefetch: false });
			void queryClient.invalidateQueries({ queryKey: cloudDailyUsageQueryKey }, { cancelRefetch: false });
		} else if (showPeriod) {
			void spend.refetch({ cancelRefetch: false });
		} else {
			limitRefresh.start();
		}
	};
	const limitsFetching = isCloud ? cloudLimits.isFetching || cloudAccounts.isFetching : accounts.isFetching;
	const refreshing = cloudPlan ? billingFetching + dailyFetching > 0 : showPeriod ? spend.isFetching : limitRefresh.pending || limitsFetching;
	const loading = <UsageSkeleton view={view === "limits" ? "limits" : "spend"} />;
	const failed = (error: Error) => <p role="alert" className="py-16 text-center text-sm text-destructive wrap-anywhere">{error.message}</p>;
	const staleError = (error: Error | null) => (error ? <p role="alert" className="mb-4 text-xs text-destructive">{error.message}</p> : null);
	const rangeSource = isCloud ? cloudUsage.data?.report : report.data;
	const range = rangeSource ? formatRange(rangeSource.since, rangeSource.until, i18n.language) : null;
	const readings = isCloud ? cloudLimits : accounts;
	const limitsError = (isCloud ? cloudAccounts.error : null) ?? readings.error ?? limitRefresh.error;
	const limitsBody = () => {
		if (isCloud && cloudLimits.data === null) {
			return (
				<>
					{staleError(limitsError)}
					<div className="flex flex-1 flex-col items-center justify-center gap-1 pb-empty-offset-y text-center">
						<p className="text-control font-medium text-foreground">{t("usage.cloudLimits.unavailable.title")}</p>
						<p className="max-w-sm text-xs text-muted-foreground">{t("usage.cloudLimits.unavailable.body")}</p>
					</div>
				</>
			);
		}
		// The account list can succeed independently of its first limits read.
		const content = isCloud
			? cloudAccounts.data && (
				<CloudUsageLimits
					accounts={cloudAccounts.data}
					limits={cloudLimits.data ?? []}
					now={now}
					loading={cloudLimits.data === undefined && cloudLimits.isFetching}
					refreshFailed={Boolean(limitsError)}
				/>
			)
			: accounts.data && <UsageLimits accounts={accounts.data} now={now} refreshFailed={Boolean(limitsError)} />;
		if (!content) return limitsError ? failed(limitsError) : loading;
		return (
			<>
				{limitsError ? <p role="alert" className="mb-4 text-xs text-destructive wrap-anywhere">{t("usage.limits.refreshFailed")} · {limitsError.message}</p> : null}
				{content}
			</>
		);
	};
	const selectedProjectName = projectFilter === ALL_PROJECTS ? null : projectNames.get(projectFilter) ?? projectFilter;

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<Gauge className="size-icon-sm" aria-hidden="true" />}>{t("usage.title")}</PageTopbarTitle>} />
			<div className="shrink-0">
				<div className="mx-auto w-full max-w-6xl px-6 pt-3">
					<div className="flex min-h-control-md flex-wrap items-center gap-2">
						<div role="group" aria-label={t("usage.views")} className="flex min-w-0 items-center gap-1">
							{views.map((value) => (
								<Button key={value} type="button" size="sm" variant="ghost" aria-pressed={view === value} onClick={() => { setTab(value); setScope(scope); }}>
									{t(`usage.view.${value}`)}
								</Button>
							))}
						</div>
						<div className="ms-auto flex shrink-0 items-center gap-0.5">
							{!isCloud && view === "spend" && filterProjects.length > 0 ? (
								<DropdownMenu>
									<Tooltip>
										<TooltipTrigger asChild>
											<DropdownMenuTrigger asChild>
												<Button type="button" size="icon-sm" variant="quiet" aria-label={t("usage.filter")} data-active={projectFilter !== ALL_PROJECTS ? "true" : undefined}>
													<Filter aria-hidden="true" className="size-icon-sm" />
												</Button>
											</DropdownMenuTrigger>
										</TooltipTrigger>
										<TooltipContent side="bottom">{t("usage.filter")}</TooltipContent>
									</Tooltip>
									<DropdownMenuContent align="end" className="max-h-72 min-w-52 overflow-y-auto" data-browser-native-overlay="true">
										<DropdownMenuLabel>{t("usage.projectFilter")}</DropdownMenuLabel>
										<DropdownMenuRadioGroup value={projectFilter} onValueChange={setProjectFilter}>
											<DropdownMenuRadioItem value={ALL_PROJECTS}>{t("usage.allProjects")}</DropdownMenuRadioItem>
											{filterProjects.map((project) => <DropdownMenuRadioItem key={project.id} value={project.id}><span className="truncate">{projectNames.get(project.id) ?? project.name}</span></DropdownMenuRadioItem>)}
										</DropdownMenuRadioGroup>
									</DropdownMenuContent>
								</DropdownMenu>
							) : null}
							{showPeriod ? (
								<div className="flex items-center gap-0.5">
									<Button type="button" variant="quiet" size="icon-sm" aria-label={t("usage.period.previous")} onClick={() => setOffset((value) => value + 1)}>
										<ChevronLeft aria-hidden="true" className="size-icon-sm" />
									</Button>
									<SettingsOptionMenu
										aria-label={t("usage.period")}
										value={String(days)}
										options={PERIODS.map((period) => ({ value: String(period.days), label: t(period.label) }))}
										onChange={(value) => {
											setDays(Number(value));
											setOffset(0);
										}}
										menuAlign="end"
										triggerClassName="h-(--size-control-md)! text-xs!"
										renderTrigger={(selected) => (
											<span className="min-w-0 truncate">
												{offset === 0 || !range ? selected?.label : null}
												{range ? <span className="text-muted-foreground">{offset === 0 ? ` · ${range}` : range}</span> : null}
											</span>
										)}
									/>
									<Button type="button" variant="quiet" size="icon-sm" aria-label={t("usage.period.next")} disabled={offset === 0} onClick={() => setOffset((value) => Math.max(0, value - 1))}>
										<ChevronRight aria-hidden="true" className="size-icon-sm" />
									</Button>
								</div>
							) : null}
							<Tooltip>
								<TooltipTrigger asChild>
									<Button type="button" variant="quiet" size="icon-sm" aria-label={t("usage.refresh")} disabled={cloudLimitsView && !org?.id} loading={refreshing} onClick={refresh}>
										<RefreshCw aria-hidden="true" className="size-icon-sm" />
									</Button>
								</TooltipTrigger>
								<TooltipContent side="bottom">{t("usage.refresh")}</TooltipContent>
							</Tooltip>
							{cloudAvailable ? (
								<div role="group" aria-label={t("usage.scope")} className="ms-1.5 flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
									{SCOPES.map((value) => (
										<Button key={value} type="button" size="sm" variant={scope === value ? "secondary" : "ghost"} aria-pressed={scope === value} onClick={() => setScope(value)}>
											{t(`usage.scope.${value}`)}
										</Button>
									))}
								</div>
							) : null}
						</div>
					</div>
					{!isCloud && view === "spend" && selectedProjectName ? (
						<div className="mt-2 flex flex-wrap items-center gap-1.5">
							<FilterChip
								label={t("usage.projectFilter")}
								value={selectedProjectName}
								removeLabel={t("usage.removeFilter", { filter: `${t("usage.projectFilter")}: ${selectedProjectName}` })}
								onRemove={() => setProjectFilter(ALL_PROJECTS)}
							/>
						</div>
					) : null}
				</div>
			</div>
			<ScrollArea.Root asChild type="hover" scrollHideDelay={500}>
				<main className="relative min-h-0 flex-1 overflow-hidden">
					{/* An empty page sits in the middle of the height; Radix's inner box has to stretch for that. */}
					<ScrollArea.Viewport className="h-full w-full overscroll-contain focus-visible:outline-none [&>div]:flex! [&>div]:min-h-full [&>div]:flex-col">
						<div className="mx-auto flex w-full max-w-6xl flex-1 flex-col px-6 pt-5 pb-6">
							<UsageNudge className="mb-5" />
							{view === "limits" ? limitsBody() : cloudPlan ? <CloudPlanUsage now={now} /> : cloudSpend ? (
								cloudUsage.data ? (
									<>
										{staleError(cloudUsage.error)}
										<div className={cn("transition-opacity", cloudUsage.isPlaceholderData && "opacity-60", cloudUsage.data.report.rows.length === 0 && "flex flex-1 flex-col")}>
											<CloudTokenUsage illustration={!periodChosen && !cloudUsage.error} usage={cloudUsage.data} unit={unit} onUnitChange={setUnit} />
										</div>
									</>
								) : cloudUsage.error ? failed(cloudUsage.error) : loading
							) : report.data && report.data.rows.length > 0 ? (
								<>
									{staleError(report.error)}
									<div className={cn("transition-opacity", report.isPlaceholderData && "opacity-60")}>
										<UsageSpend report={report.data} unit={unit} onUnitChange={setUnit} projectNames={projectNames} />
									</div>
								</>
							) : report.isLoading ? (
								loading
							) : report.error ? (
								failed(report.error)
							) : (
								<EmptyState className="flex-1 justify-center pb-empty-offset-y" scene={periodChosen || projectFilter !== ALL_PROJECTS ? undefined : "usage"} title={t("usage.empty.title")} description={t("usage.empty.body")} />
							)}
						</div>
					</ScrollArea.Viewport>
					<ScrollArea.Scrollbar orientation="vertical" className="z-10 flex w-2 touch-none select-none p-0.5">
						<ScrollArea.Thumb className="relative flex-1 rounded-full bg-[color-mix(in_srgb,var(--color-scrollbar)_42%,transparent)] hover:bg-[color-mix(in_srgb,var(--color-scrollbar)_56%,transparent)]" />
					</ScrollArea.Scrollbar>
				</main>
			</ScrollArea.Root>
		</div>
	);
}

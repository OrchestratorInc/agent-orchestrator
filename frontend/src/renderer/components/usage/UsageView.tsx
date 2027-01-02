import { ChevronLeft, ChevronRight, Gauge, RefreshCw } from "lucide-react";
import { Filter } from "@/components/app-icons";
import { ScrollArea } from "radix-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAgentAccountActions, useAgentAccounts } from "../../hooks/useAgentAccounts";
import { useCloudAgentAccountActions, useCloudAgentAccountLimits, useCloudAgentAccounts } from "../../hooks/useCloudAgentAccounts";
import { useConnectedHosts } from "../../hooks/useHostConnection";
import { useNow } from "../../hooks/useNow";
import { cloudBillingQueryKey } from "../../hooks/useCloudBilling";
import { cloudDailyUsageQueryKey, useCloudPlanUsageAvailable } from "../../hooks/useCloudDailyUsage";
import { useCloudTokenUsage, useCloudTokenUsageAvailable } from "../../hooks/useCloudTokenUsage";
import { useUsageReport } from "../../hooks/useUsageReport";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { labelForHost } from "../../lib/host-clients";
import { LOCAL_HOST, type HostId } from "../../lib/hosts";
import { formatRange } from "../../lib/usage-format";
import type { UsageUnit } from "../../lib/usage-report";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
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
import { CloudUsageLimits } from "./CloudUsageLimits";
import { UsageLimits } from "./UsageLimits";
import { UsageNudge } from "../nudges/Nudges";
import { UsageSkeleton } from "./UsageSkeleton";
import { UsageSpend } from "./UsageSpend";

/** Limits and Spend in both scopes; AO Cloud (the org's plan usage) in Cloud only. */
export type UsageTab = "limits" | "spend" | "aoCloud";
const LOCAL_VIEWS: UsageTab[] = ["limits", "spend"];
/** Where the sessions ran: this computer or a connected one (the daemon's report), or AO Cloud. */
export type UsageScope = "local" | "cloud";
const SCOPES: UsageScope[] = ["local", "cloud"];
const ALL_PROJECTS = "all";
const PERIODS = [
	{ days: 1, label: "usage.period.day" },
	{ days: 7, label: "usage.period.week" },
	{ days: 30, label: "usage.period.month" },
	{ days: 90, label: "usage.period.quarter" },
] as const;
const DEFAULT_DAYS = 7;

export function UsageView({ initialHostId = LOCAL_HOST, initialScope, initialView = "limits" }: { initialHostId?: HostId; initialScope?: UsageScope; initialView?: UsageTab } = {}) {
	const { t, i18n } = useTranslation();
	const [tab, setTab] = useState<UsageTab>(initialView);
	const [selectedScope, setScope] = useState<UsageScope>(initialScope ?? (initialView === "aoCloud" ? "cloud" : "local"));
	const [selectedHostId, setSelectedHostId] = useState<HostId>(initialHostId);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [unit, setUnit] = useState<UsageUnit>("cost");
	const [days, setDays] = useState(DEFAULT_DAYS);
	const [offset, setOffset] = useState(0);
	const [projectFilter, setProjectFilter] = useState(ALL_PROJECTS);
	// A refresh in flight: a vendor read (Codex limits) can outlast every query's fetch.
	const [refreshPending, setRefreshPending] = useState(false);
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

	const connectedHosts = useConnectedHosts();
	const hostId = selectedHostId === LOCAL_HOST ? undefined : selectedHostId;
	const hostOffline = !isCloud && hostId !== undefined && !connectedHosts.includes(hostId);
	const hostLabel = hostId ? labelForHost(hostId) ?? t("remote.hostLabel", { hostId }) : undefined;
	const computers = [
		{ value: LOCAL_HOST, label: t("settings.harness.thisComputer") },
		...connectedHosts.map((id) => ({ value: id, label: labelForHost(id) ?? id, group: t("remote.hosts") })),
		...(hostOffline ? [{ value: hostId, label: hostLabel ?? hostId, group: t("remote.hosts") }] : []),
	];

	const localWorkspaces = useWorkspaceQuery({ includeCloud: false }).data;
	const remoteWorkspaces = useRemoteWorkspaces({ enabled: !isCloud && hostId !== undefined }).data;
	const projects = useMemo(
		() => (hostId ? remoteWorkspaces : localWorkspaces ?? []).filter((workspace) => (workspace.hostId || undefined) === hostId && workspace.kind !== CLOUD_PROJECT_KIND),
		[hostId, localWorkspaces, remoteWorkspaces],
	);
	const projectNames = useMemo(
		() => new Map(projects.map((project) => [project.id, project.id === STANDALONE_WORKSPACE_ID ? t("standalone.workspaceName") : project.name])),
		[projects, t],
	);
	const filterProjects = useMemo(() => projects.filter((project) => project.id !== STANDALONE_WORKSPACE_ID), [projects]);
	const localSpend = !isCloud && view === "spend";
	const report = useUsageReport(days, offset, projectFilter === ALL_PROJECTS ? undefined : projectFilter, localSpend && !hostOffline, hostId);
	const accounts = useAgentAccounts(!isCloud && view === "limits" && !hostOffline, hostId);
	const accountActions = useAgentAccountActions(hostId);
	const isLimits = !isCloud && view === "limits";
	const showPeriod = view === "spend";
	const periodChosen = days !== DEFAULT_DAYS || offset !== 0;
	// AO Cloud's subscription logins and their plan limits: Cloud's Limits view.
	const cloudAccounts = useCloudAgentAccounts(cloudLimitsView);
	const cloudLimits = useCloudAgentAccountLimits(cloudLimitsView);
	const cloudActions = useCloudAgentAccountActions();

	const refresh = async () => {
		if (isCloud) {
			setRefreshPending(true);
			try {
				if (cloudSpend) await cloudUsage.refetch();
				else if (cloudLimitsView) await cloudActions.refreshLimits();
				else if (cloudPlan) {
					await Promise.all([
						queryClient.invalidateQueries({ queryKey: cloudBillingQueryKey }),
						queryClient.invalidateQueries({ queryKey: cloudDailyUsageQueryKey }),
					]);
				}
			} catch (error) {
				showGlobalToast(t("usage.limits.refreshFailed"), error instanceof Error ? error.message : undefined, "error");
			} finally {
				setRefreshPending(false);
			}
			return;
		}
		if (!isLimits) {
			await report.refetch();
			return;
		}
		setRefreshPending(true);
		try {
			await accountActions.refresh();
		} catch (error) {
			showGlobalToast(t("usage.limits.refreshFailed"), error instanceof Error ? error.message : undefined, "error");
		} finally {
			setRefreshPending(false);
		}
	};
	const refreshing = refreshPending || (isCloud ? (cloudSpend && cloudUsage.isFetching) || (cloudLimitsView && (cloudLimits.isFetching || cloudAccounts.isFetching)) : isLimits ? accounts.isFetching : report.isFetching);
	const loading = <UsageSkeleton view={view === "limits" ? "limits" : "spend"} />;
	const failed = (error: Error) => <p role="alert" className="py-16 text-center text-sm text-destructive">{error.message}</p>;
	const staleError = (error: Error | null) => (error ? <p role="alert" className="mb-4 text-xs text-destructive">{error.message}</p> : null);
	const rangeSource = isCloud ? cloudUsage.data?.report : report.data;
	const range = rangeSource ? formatRange(rangeSource.since, rangeSource.until, i18n.language) : null;
	const cloudLimitsError = cloudLimitsView ? cloudAccounts.error ?? cloudLimits.error : null;
	const cloudLimitsBody = cloudLimits.data === null ? (
		// The control plane keeps accounts but doesn't report their limits.
		<div className="flex flex-1 flex-col items-center justify-center gap-1 pb-empty-offset-y text-center">
			<p className="text-control font-medium text-foreground">{t("usage.cloudLimits.unavailable.title")}</p>
			<p className="max-w-sm text-xs text-muted-foreground">{t("usage.cloudLimits.unavailable.body")}</p>
		</div>
	) : cloudAccounts.data ? (
		<>
			{cloudLimitsError ? <p role="alert" className="mb-4 text-xs text-destructive">{cloudLimitsError.message}</p> : null}
			<CloudUsageLimits accounts={cloudAccounts.data} illustration={!cloudLimitsError} limits={cloudLimits.data ?? []} now={now} />
		</>
	) : cloudAccounts.error ? (
		failed(cloudAccounts.error)
	) : (
		loading
	);
	const selectedProjectName = projectFilter === ALL_PROJECTS ? null : projectNames.get(projectFilter) ?? projectFilter;

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<Gauge className="size-icon-sm" aria-hidden="true" />}>{t("usage.title")}</PageTopbarTitle>} />
			<div className="shrink-0">
				<div className="mx-auto w-full max-w-6xl px-6 pt-3">
					<div className="flex min-h-control-md items-center gap-2">
						<div role="group" aria-label={t("usage.views")} className="flex min-w-0 items-center gap-1">
							{views.map((value) => (
								<Button key={value} type="button" size="sm" variant="ghost" aria-pressed={view === value} onClick={() => { setTab(value); setScope(scope); }}>
									{t(`usage.view.${value}`)}
								</Button>
							))}
						</div>
						<div className="ms-auto flex shrink-0 items-center gap-0.5">
							{!isCloud && !hostOffline && view === "spend" && filterProjects.length > 0 ? (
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
									<Button type="button" variant="quiet" size="icon-sm" aria-label={t("usage.refresh")} loading={refreshing} disabled={hostOffline} onClick={() => void refresh()}>
										<RefreshCw aria-hidden="true" className="size-icon-sm" />
									</Button>
								</TooltipTrigger>
								<TooltipContent side="bottom">{t("usage.refresh")}</TooltipContent>
							</Tooltip>
							{!isCloud && computers.length > 1 ? (
								<SettingsOptionMenu
									aria-label={t("usage.computer")}
									value={selectedHostId}
									options={computers}
									onChange={(value) => {
										setSelectedHostId(value);
										setProjectFilter(ALL_PROJECTS);
									}}
									menuAlign="end"
									triggerClassName="h-(--size-control-md)! max-w-60"
									renderTrigger={(selected) => <span className="min-w-0 truncate text-xs">{selected?.label}</span>}
								/>
							) : null}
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
							{isCloud ? (
								<>
									{cloudPlan ? <CloudPlanUsage now={now} /> : cloudLimitsView ? cloudLimitsBody : cloudUsage.data ? (
										<>
											{staleError(cloudUsage.error)}
											<div className={cn("transition-opacity", cloudUsage.isPlaceholderData && "opacity-60", cloudUsage.data.report.rows.length === 0 && "flex flex-1 flex-col")}>
												<CloudTokenUsage illustration={!periodChosen && !cloudUsage.error} usage={cloudUsage.data} unit={unit} onUnitChange={setUnit} />
											</div>
										</>
									) : cloudUsage.error ? (
										failed(cloudUsage.error)
									) : (
										loading
									)}
								</>
							) : hostOffline ? (
								<p role="alert" className="py-16 text-center text-sm text-destructive">{t("remote.hostOffline")}</p>
							) : isLimits ? (
								accounts.data ? (
									<>
										{staleError(accounts.error)}
										<UsageLimits accounts={accounts.data} illustration={!accounts.error} now={now} hostId={hostId} hostLabel={hostLabel} />
									</>
								) : accounts.isLoading ? (
									loading
								) : accounts.error ? (
									failed(accounts.error)
								) : (
									<UsageLimits accounts={[]} now={now} hostId={hostId} />
								)
							) : report.data && report.data.rows.length > 0 ? (
								<>
									{staleError(report.error)}
									<div className={cn("transition-opacity", report.isPlaceholderData && "opacity-60")}>
										<UsageSpend report={report.data} unit={unit} onUnitChange={setUnit} projectNames={projectNames} hostId={hostId} />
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

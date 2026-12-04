import { ChevronLeft, ChevronRight, Gauge, RefreshCw } from "lucide-react";
import { Filter } from "@/components/app-icons";
import { ScrollArea } from "radix-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAgentAccountActions, useAgentAccounts } from "../../hooks/useAgentAccounts";
import { useCloudAgentAccountActions, useCloudAgentAccountLimits, useCloudAgentAccounts } from "../../hooks/useCloudAgentAccounts";
import { cloudBillingQueryKey } from "../../hooks/useCloudBilling";
import { cloudDailyUsageQueryKey, useCloudPlanUsageAvailable } from "../../hooks/useCloudDailyUsage";
import { useCloudTokenUsage, useCloudTokenUsageAvailable } from "../../hooks/useCloudTokenUsage";
import { useUsageReport } from "../../hooks/useUsageReport";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { formatRange } from "../../lib/usage-format";
import type { UsageUnit } from "../../lib/usage-report";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID } from "../../types/workspace";
import { SettingsOptionMenu } from "../settings/SettingsOptionMenu";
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
import { UsageSkeleton } from "./UsageSkeleton";
import { UsageSpend } from "./UsageSpend";

type UsageTab = "spend" | "limits";
const VIEWS: UsageTab[] = ["spend", "limits"];
/** Where the sessions ran: this computer (the daemon's report) or AO Cloud. */
type UsageScope = "local" | "cloud";
const SCOPES: UsageScope[] = ["local", "cloud"];
const ALL_PROJECTS = "all";
const PERIODS = [
	{ days: 1, label: "usage.period.day" },
	{ days: 7, label: "usage.period.week" },
	{ days: 30, label: "usage.period.month" },
	{ days: 90, label: "usage.period.quarter" },
] as const;

function useNow(intervalMs: number): Date {
	const [now, setNow] = useState(() => new Date());
	useEffect(() => {
		const id = window.setInterval(() => setNow(new Date()), intervalMs);
		return () => window.clearInterval(id);
	}, [intervalMs]);
	return now;
}

export function UsageView() {
	const { t, i18n } = useTranslation();
	const [tab, setTab] = useState<UsageTab>("spend");
	const [selectedScope, setScope] = useState<UsageScope>("local");
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [unit, setUnit] = useState<UsageUnit>("cost");
	const [days, setDays] = useState(7);
	const [offset, setOffset] = useState(0);
	const [projectFilter, setProjectFilter] = useState(ALL_PROJECTS);
	const [refreshingLimits, setRefreshingLimits] = useState(false);
	const now = useNow(30_000);
	const queryClient = useQueryClient();
	// The Cloud view shows the org's plan usage (self-serve billing) and the
	// person's token usage (agent accounts), each where the control plane has it.
	const tokenUsageAvailable = useCloudTokenUsageAvailable();
	const planUsageAvailable = useCloudPlanUsageAvailable();
	const cloudAvailable = tokenUsageAvailable || planUsageAvailable;
	const scope: UsageScope = cloudAvailable ? selectedScope : "local";
	const isCloud = scope === "cloud";
	const cloudTokens = isCloud && tokenUsageAvailable;
	const cloudUsage = useCloudTokenUsage(days, offset, cloudTokens, now);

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
	const report = useUsageReport(days, offset, projectFilter === ALL_PROJECTS ? undefined : projectFilter);
	const accounts = useAgentAccounts(!isCloud && tab === "limits");
	const accountActions = useAgentAccountActions();
	const isLimits = !isCloud && tab === "limits";
	const showPeriod = isCloud ? cloudTokens : tab === "spend";
	// AO Cloud's subscription accounts and their plan limits show in the Cloud view, beside its token usage.
	const cloudAccounts = useCloudAgentAccounts(cloudTokens);
	const cloudLimits = useCloudAgentAccountLimits(cloudTokens);
	const cloudActions = useCloudAgentAccountActions();

	const refresh = async () => {
		if (isCloud) {
			try {
				await Promise.all([
					planUsageAvailable ? queryClient.invalidateQueries({ queryKey: cloudBillingQueryKey }) : null,
					planUsageAvailable ? queryClient.invalidateQueries({ queryKey: cloudDailyUsageQueryKey }) : null,
					...(cloudTokens ? [cloudUsage.refetch(), cloudActions.refreshLimits()] : []),
				]);
			} catch (error) {
				showGlobalToast(t("usage.limits.refreshFailed"), error instanceof Error ? error.message : undefined, "error");
			}
			return;
		}
		if (!isLimits) {
			await report.refetch();
			return;
		}
		setRefreshingLimits(true);
		try {
			await accountActions.refresh();
		} catch (error) {
			showGlobalToast(t("usage.limits.refreshFailed"), error instanceof Error ? error.message : undefined, "error");
		} finally {
			setRefreshingLimits(false);
		}
	};
	const refreshing = isCloud ? cloudTokens && (cloudUsage.isFetching || cloudLimits.isFetching) : isLimits ? refreshingLimits || accounts.isFetching : report.isFetching;
	const loading = <UsageSkeleton view={isLimits ? "limits" : "spend"} />;
	const failed = (error: Error) => <p role="alert" className="py-16 text-center text-sm text-destructive">{error.message}</p>;
	const staleError = (error: Error | null) => (error ? <p role="alert" className="mb-4 text-xs text-destructive">{error.message}</p> : null);
	const rangeSource = isCloud ? cloudUsage.data?.report : report.data;
	const range = rangeSource ? formatRange(rangeSource.since, rangeSource.until, i18n.language) : null;
	const cloudLimitsError = cloudTokens ? cloudAccounts.error ?? cloudLimits.error : null;
	// null: the control plane keeps accounts but does not report their limits.
	const cloudLimitsSection = cloudTokens && cloudLimits.data !== null ? (
		<>
			{cloudLimitsError ? <p role="alert" className="mb-4 text-xs text-destructive">{cloudLimitsError.message}</p> : null}
			<CloudUsageLimits className="mb-10" accounts={cloudAccounts.data ?? []} limits={cloudLimits.data ?? []} now={now} />
		</>
	) : null;
	const selectedProjectName = projectFilter === ALL_PROJECTS ? null : projectNames.get(projectFilter) ?? projectFilter;

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<Gauge className="size-icon-md" aria-hidden="true" />}>{t("usage.title")}</PageTopbarTitle>} />
			<div className="shrink-0">
				<div className="mx-auto w-full max-w-6xl px-6 pt-3">
					<div className="flex min-h-control-md items-center gap-2">
						{cloudAvailable ? (
							<div role="group" aria-label={t("usage.scope")} className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
								{SCOPES.map((value) => (
									<Button key={value} type="button" size="sm" variant={scope === value ? "secondary" : "ghost"} aria-pressed={scope === value} onClick={() => setScope(value)}>
										{t(`usage.scope.${value}`)}
									</Button>
								))}
							</div>
						) : null}
						{isCloud ? null : (
							<div role="group" aria-label={t("usage.views")} className="flex min-w-0 items-center gap-1">
								{VIEWS.map((view) => (
									<Button key={view} type="button" size="sm" variant="ghost" aria-pressed={tab === view} onClick={() => setTab(view)}>
										{t(`usage.view.${view}`)}
									</Button>
								))}
							</div>
						)}
						<div className="ms-auto flex shrink-0 items-center gap-0.5">
							{!isCloud && tab === "spend" && filterProjects.length > 0 ? (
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
									<Button type="button" variant="quiet" size="icon-sm" aria-label={t("usage.refresh")} disabled={refreshing} onClick={() => void refresh()}>
										<RefreshCw aria-hidden="true" className={cn("size-icon-sm", refreshing && "animate-spin motion-reduce:animate-none")} />
									</Button>
								</TooltipTrigger>
								<TooltipContent side="bottom">{t("usage.refresh")}</TooltipContent>
							</Tooltip>
						</div>
					</div>
					{!isCloud && tab === "spend" && selectedProjectName ? (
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
					<ScrollArea.Viewport className="h-full w-full overscroll-contain focus-visible:outline-none">
						<div className="mx-auto w-full max-w-6xl px-6 pt-5 pb-6">
							{isCloud ? (
								<>
									{planUsageAvailable ? <CloudPlanUsage className="mb-10" now={now} /> : null}
									{cloudLimitsSection}
									{!cloudTokens ? null : cloudUsage.data ? (
										<>
											{staleError(cloudUsage.error)}
											<div className={cn("transition-opacity", cloudUsage.isPlaceholderData && "opacity-60")}>
												<CloudTokenUsage usage={cloudUsage.data} unit={unit} onUnitChange={setUnit} />
											</div>
										</>
									) : cloudUsage.error ? (
										failed(cloudUsage.error)
									) : (
										loading
									)}
								</>
							) : isLimits ? (
								accounts.data ? (
									<>
										{staleError(accounts.error)}
										<UsageLimits accounts={accounts.data} now={now} />
									</>
								) : accounts.isLoading ? (
									loading
								) : accounts.error ? (
									failed(accounts.error)
								) : (
									<UsageLimits accounts={[]} now={now} />
								)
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
								<div className="flex flex-col items-center gap-1 py-16 text-center">
									<p className="text-control font-medium text-foreground">{t("usage.empty.title")}</p>
									<p className="max-w-sm text-xs text-muted-foreground">{t("usage.empty.body")}</p>
								</div>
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

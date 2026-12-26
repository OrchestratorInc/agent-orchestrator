import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ScrollArea } from "radix-ui";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ArrowDownUp, ArrowUpRight, Bell, BellRing, CalendarClock, CircleAlert, Cloud, Folder, ChevronDown, Clock, GitPullRequest, Laptop, ListChecks, FileText, Filter, History, Monitor, Pause, Pencil, Play, Plus, Repeat, Trash2, TriangleAlert, type AppIcon, StickyNote } from "@/components/app-icons";
import { Button, GHOST_PILL_CLASS } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { ResizeHandle } from "./ResizeHandle";
import { EmptyState } from "./EmptyState";
import { PageTopbar, PageTopbarTitle } from "./PageTopbar";
import { FilterChip, ToolbarSearch } from "./PageToolbar";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
} from "./ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Pressable } from "./ui/pressable";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Switch } from "./ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { ConfirmDialog } from "./ConfirmDialog";
import { CopyButton } from "./chat/CopyButton";
import { fetchMobileStatus, mobileStatusQueryKey, tunnelUrl } from "./settings/ConnectMobileContent";
import { formatDuration } from "./SessionMemoryPanel";
import { AgentModelField } from "./settings/ProjectAgentRoleControls";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import { switchEffort, type PendingAgentSwitch } from "./chat/AgentSwitchPicker";
import { TRIGGER_CLASS } from "./chat/TurnSettingsBar";
import { agentModelsQueryOptions } from "../hooks/useAgentModelsQuery";
import { useAgentReadinessQuery, type AgentReadinessSnapshot } from "../hooks/useAgentReadinessQuery";
import { useProjectWorkerDefaults } from "../hooks/useProjectDefaultWorker";
import { useResizable } from "../hooks/useResizable";
import { useSettings } from "../hooks/useSettings";
import { useCloudProjectsQuery, useRemoteWorkspaces, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { CLOUD_PROJECT_KIND, STANDALONE_PROJECT_KIND, STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { agentLabel } from "../lib/agent-options";
import {
	CLOUD_AUTOMATION_HARNESSES,
	cloudAutomationsQueryKey,
	cloudAutomationActiveRun,
	cloudAutomationErrorMessage,
	cloudRunErrorMessage,
	isCloudRunInFlight,
	useCloudAutomationRuns,
	useCloudAutomations,
	useCreateCloudAutomation,
	useDeleteCloudAutomation,
	useRunCloudAutomationNow,
	useSubscribeCloudAutomation,
	useUpdateCloudAutomation,
	type CloudAutomation,
} from "../hooks/useCloudAutomations";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useProviderConnections } from "../hooks/useProviderConnections";
import { labelForHost } from "../lib/host-clients";
import { refKey, type HostId } from "../lib/hosts";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { CloudCpError, type CloudCpUpdateAutomationRequest } from "../lib/cloud-cp";
import { useUiStore } from "../stores/ui-store";
import {
	buildRankedAgentOptions,
	listedAgentId,
	DEFAULT_AGENT_PRIORITY_RANK,
	isReadyAgent,
} from "../lib/agent-select-options";
import {
	buildRRuleFromSchedule,
	clampHourDraft,
	clampMinuteDraft,
	clampMonthDayDraft,
	describeSchedule,
	formatTimeDraft,
	nextScheduledRun,
	nowLocalHHMM,
	parseHourMinute,
	parseTimeValue,
	scheduleFieldsFromRRule,
	schedulesEqual,
	WEEKDAY_CODES,
	type ScheduleFields,
	type WeekdayCode,
} from "../lib/automation-schedule";
import {
	useAutomationRuns,
	daemonProjectId,
	useAutomations,
	useCreateAutomation,
	useDeleteAutomation,
	useRemoteAutomations,
	useRunAutomation,
	useUpdateAutomation,
	type Automation,
	type CreateAutomationInput,
} from "../hooks/useAutomations";
import {
	centeredOnboardingDialogClass,
	onboardingAlertErrorClass,
	onboardingFieldErrorClass,
	onboardingFieldHintClass,
	onboardingFooterActionsEndClass,
	onboardingFormLabelClass,
} from "../lib/onboarding-ui";
import { AUTOMATION_TEMPLATES, type AutomationTemplateID, type AutomationUseCase } from "../lib/automation-templates";
import { automationPromptLengthBucket, captureRendererEvent } from "../lib/telemetry";
import { cn } from "../lib/utils";

type StatusFilter = "all" | "enabled" | "paused";
type SortOrder = "nextRun" | "name" | "created";
type StarterTemplateID = Exclude<AutomationTemplateID, "custom">;

const STATUS_FILTERS: StatusFilter[] = ["all", "enabled", "paused"];
const SORT_ORDERS: SortOrder[] = ["nextRun", "name", "created"];
// The quiet captions over the form's and the details panel's sections.
const FORM_CAPTION_CLASS = "text-xs font-medium text-muted-foreground";
const TEMPLATE_ICONS = { daily_pr_review_v1: GitPullRequest, daily_issue_triage_v1: ListChecks, weekly_release_notes_v1: FileText };

/** "Yesterday, 9:15 AM" to "Tomorrow, …", then "Mon, 9:00 AM" within the coming week, "Fri, Nov 13, 9:15 AM" otherwise, and the year when it isn't this one. */
function displayRelativeTime(date: Date, t: TFunction, locale?: string) {
	const days = Math.round((new Date(date).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
	if (Math.abs(days) <= 1) {
		const day = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(days, "day");
		const time = new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(date);
		return t("automations.relativeDayTime", { day: day.charAt(0).toLocaleUpperCase(locale) + day.slice(1), time });
	}
	const withinWeek = days > 1 && days < 7;
	const otherYear = date.getFullYear() !== new Date().getFullYear();
	return new Intl.DateTimeFormat(locale, { weekday: "short", ...(withinWeek ? {} : { month: "short", day: "numeric" }), ...(otherYear ? { year: "numeric" } : {}), hour: "numeric", minute: "2-digit" }).format(date);
}

function timestamp(value?: string) {
	return value ? Date.parse(value) || 0 : 0;
}

/** This computer's IANA timezone, the zone a new automation's clock time is in. */
function localTimezone() {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** One row of the list: an automation of this computer's daemon or a connected remote machine's (hostId), or one that runs in AO Cloud. */
type ListedAutomation = {
	key: string;
	displayName: string;
	enabled: boolean;
	nextRunAt?: string;
	createdAt: string;
	projectId: string;
	hostId?: HostId;
	local?: Automation;
	cloud?: CloudAutomation;
};

function listLocal(item: Automation, hostId?: HostId): ListedAutomation {
	return { key: hostId ? `host:${refKey({ host: hostId, id: item.id })}` : `local:${item.id}`, displayName: item.displayName, enabled: item.enabled, nextRunAt: item.trigger === "call" ? undefined : item.nextRunAt, createdAt: item.createdAt, projectId: item.projectId, hostId, local: item };
}

function hostDisplayName(hostId: HostId) {
	return labelForHost(hostId) ?? hostId;
}

function listCloud(item: CloudAutomation): ListedAutomation {
	return { key: `cloud:${item.id}`, displayName: item.displayName, enabled: item.enabled, nextRunAt: item.nextRunAt, createdAt: item.createdAt, projectId: item.projectId, cloud: item };
}

/** Orders the list: soonest next run first with paused ones last, by name, or newest first. */
function sortAutomations(items: ListedAutomation[], order: SortOrder) {
	const byName = (left: ListedAutomation, right: ListedAutomation) => left.displayName.localeCompare(right.displayName);
	return [...items].sort((left, right) => {
		if (order === "name") return byName(left, right);
		if (order === "created") return timestamp(right.createdAt) - timestamp(left.createdAt) || byName(left, right);
		if (left.enabled !== right.enabled) return left.enabled ? -1 : 1;
		const leftNext = timestamp(left.nextRunAt) || Number.POSITIVE_INFINITY;
		const rightNext = timestamp(right.nextRunAt) || Number.POSITIVE_INFINITY;
		return leftNext === rightNext ? byName(left, right) : leftNext - rightNext;
	});
}

/** "Weekdays at 9:00 AM": a rule's cadence and clock time as a person reads it. */
function useScheduleLabel() {
	const { t, i18n } = useTranslation();
	const locale = i18n.resolvedLanguage;
	return (rrule: string) => {
		const summary = describeSchedule(rrule);
		// Rule times are wall-clock values in the automation's timezone, so format them without shifting.
		const time = summary.time
			? new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(new Date(Date.UTC(2000, 0, 1, summary.time.hour, summary.time.minute)))
			: null;
		const at = time ? "At" : "";
		switch (summary.kind) {
			case "daily":
				return t(`automations.summary.daily${at}`, { time });
			case "weekdays":
				return t(`automations.summary.weekdays${at}`, { time });
			case "weekly": {
				const shortDay = (day: WeekdayCode) => new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2026, 0, 5 + WEEKDAY_CODES.indexOf(day))));
				const days = summary.days.length === 1 ? t(`automations.weekday.${summary.days[0]}`) : summary.days.map(shortDay).join(", ");
				return t(`automations.summary.weekly${at}`, { days, time });
			}
			case "monthly":
				return t(`automations.summary.monthly${at}`, { day: summary.day, time });
			default:
				return summary.frequency
					? t(`automations.summary.other${at}`, { frequency: t(`automations.frequency.${summary.frequency}`, { defaultValue: summary.frequency }), time })
					: t("automations.summary.custom");
		}
	};
}

export function AutomationsView() {
	const { t } = useTranslation();
	const query = useAutomations();
	const remote = useRemoteAutomations();
	const workspaces = useWorkspaceQuery().data ?? [];
	const remoteWorkspaces = useRemoteWorkspaces().data;
	// Whether each listed session has ended: a cloud run's session may outlive
	// its run (an automation that keeps it) or end before it (deleted mid-run).
	const sessionTerminated = useMemo(() => new Map(workspaces.flatMap((workspace) => (workspace.sessions ?? []).map((session) => [session.id, Boolean(session.isTerminated)] as const))), [workspaces]);
	const harnesses = useAgentReadinessQuery().data?.agents ?? [];
	const create = useCreateAutomation();
	const update = useUpdateAutomation();
	const remove = useDeleteAutomation();
	const runNow = useRunAutomation();
	const cloud = useCloudAutomations();
	const chatHarnesses = useCloudOffering().chatHarnesses;
	const providerConnections = useProviderConnections().data;
	const connectedCloudHarnesses = useMemo(
		() => providerConnections?.filter((connection) => connection.validationState === "valid").map((connection) => connection.provider),
		[providerConnections],
	);
	const createCloud = useCreateCloudAutomation();
	const updateCloud = useUpdateCloudAutomation();
	const removeCloud = useDeleteCloudAutomation();
	const [createDraft, setCreateDraft] = useState<{ template: AutomationTemplateID } | null>(null);
	const [search, setSearch] = useState("");
	const [status, setStatus] = useState<StatusFilter>("all");
	const [projectId, setProjectId] = useState("");
	const [sort, setSort] = useState<SortOrder>("nextRun");
	function openCreate(template: AutomationTemplateID = "custom") {
		setCreateDraft({ template });
	}
	const [editTarget, setEditTarget] = useState<Automation | null>(null);
	const [cloudEditTarget, setCloudEditTarget] = useState<CloudAutomation | null>(null);
	useLayoutEffect(() => {
		setCloudEditTarget(null);
	}, [cloud.accountId, cloud.orgId]);
	const [deleteTarget, setDeleteTarget] = useState<ListedAutomation | null>(null);
	// The selected row's key: local:<id>, host:<host ref> or cloud:<id>.
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const cloudItems = cloud.available ? cloud.data : undefined;
	const automations = useMemo(() => [
		...(query.data ?? []).map((item) => listLocal(item)),
		...remote.flatMap((host) => (host.data ?? []).map((item) => listLocal(item, host.hostId))),
		...(cloudItems ?? []).map(listCloud),
	], [query.data, remote, cloudItems]);
	// A cloud automation's project that the loaded project list lacks (deleted:
	// its automation stays, turned off, until someone deletes it) reads as not
	// found rather than as its id.
	const cloudProjects = useCloudProjectsQuery({ enabled: cloud.available }).data;
	const cloudProjectsLoaded = cloudProjects !== undefined;
	const cloudProjectIds = useMemo(() => new Set((cloudItems ?? []).map((item) => item.projectId)), [cloudItems]);
	// The organization's projects changed (one deleted here, in its settings
	// or on another device): the control plane has turned that project's
	// automations off, so read them again now rather than at the next poll.
	const listedProjectIds = useMemo(() => cloudProjects?.map((project) => project.id).sort().join("\n"), [cloudProjects]);
	const queryClient = useQueryClient();
	const previousProjectIds = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (listedProjectIds === undefined) return;
		if (previousProjectIds.current !== undefined && previousProjectIds.current !== listedProjectIds) {
			void queryClient.invalidateQueries({ queryKey: cloudAutomationsQueryKey });
		}
		previousProjectIds.current = listedProjectIds;
	}, [listedProjectIds, queryClient]);
	const projectName = (id: string, hostId?: HostId) => id === STANDALONE_WORKSPACE_ID ? t("standalone.workspaceName") : hostId
		? remoteWorkspaces.find((workspace) => workspace.hostId === hostId && workspace.id === id)?.name ?? id
		: workspaces.find((workspace) => workspace.id === id)?.name
		?? (cloudProjectsLoaded && cloudProjectIds.has(id) ? t("automations.cloud.projectNotFound") : id);
	const projectKey = (item: ListedAutomation) => item.hostId ? refKey({ host: item.hostId, id: item.projectId }) : item.projectId;
	const projectLabel = (item: ListedAutomation) => item.hostId ? `${projectName(item.projectId, item.hostId)} · ${hostDisplayName(item.hostId)}` : projectName(item.projectId);
	// Projects that own at least one automation, so the filter never offers an empty choice.
	const projectOptions = [...new Map(automations.map((item) => [projectKey(item), { id: projectKey(item), name: projectLabel(item) }])).values()];
	const needle = search.trim().toLocaleLowerCase();
	const matchesSearch = (item: ListedAutomation) => {
		const text = `${item.displayName} ${projectLabel(item)}`.toLocaleLowerCase();
		return text.includes(needle) || text.normalize("NFC").includes(needle.normalize("NFC"));
	};
	const visibleAutomations = sortAutomations(
		automations.filter((item) =>
			(status === "all" || (status === "enabled" ? item.enabled : !item.enabled)) &&
			(!projectId || projectKey(item) === projectId) &&
			matchesSearch(item)),
		sort,
	);
	const hasAutomations = automations.length > 0;
	// Details stay open only while their automation is in the visible list.
	const selected = visibleAutomations.find((item) => item.key === selectedId);
	// Forget a selection that left the list, so clearing a filter doesn't reopen it unasked.
	useEffect(() => {
		if (selectedId && !selected) setSelectedId(null);
	}, [selectedId, selected]);
	// Re-render when the day turns, so the rows' Today/Tomorrow labels stay true between refetches.
	const [dayTick, setDayTick] = useState(0);
	useEffect(() => {
		const timer = window.setTimeout(() => setDayTick((tick) => tick + 1), new Date().setHours(24, 0, 0, 0) - Date.now() + 1000);
		return () => window.clearTimeout(timer);
	}, [dayTick]);
	// Closing the details hands focus back to the row that opened them.
	function closeDetails() {
		const id = selectedId;
		flushSync(() => setSelectedId(null));
		if (id) document.getElementById(automationRowId(id))?.focus();
	}
	async function toggle(item: Automation, enabled: boolean, hostId?: HostId) {
		setActionError(null);
		try {
			await update.mutateAsync({ id: item.id, hostId, body: { enabled } });
		} catch (error) {
			setActionError(error instanceof Error ? error.message : t("automations.updateError"));
		}
	}
	async function runAutomationNow(item: Automation, hostId?: HostId) {
		setActionError(null);
		try {
			await runNow.mutateAsync({ id: item.id, hostId });
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		}
	}
	const clearFilters = () => {
		setSearch("");
		setStatus("all");
		setProjectId("");
	};
	const statusCounts: Record<StatusFilter, number> = { all: automations.length, enabled: automations.filter((item) => item.enabled).length, paused: automations.filter((item) => !item.enabled).length };
	const filterLabel = t("automations.filter.label");
	const projectFilterName = projectOptions.find((option) => option.id === projectId)?.name ?? projectName(projectId);

	const remoteFailed = remote.some((host) => host.error);
	const emptyShown = !query.isLoading && !query.error && !hasAutomations;

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<CalendarClock className="size-icon-sm" aria-hidden="true" />}>{t("automations.title")}</PageTopbarTitle>} />
			<main className="@container/automations relative flex min-h-0 flex-1 overflow-hidden">
			{/* A narrow window shows the list or the open details, never both squeezed. */}
			<ScrollArea.Root type="hover" scrollHideDelay={500} className={cn("relative min-h-0 min-w-0 flex-1 overflow-hidden", selected && "@max-3xl/automations:hidden")}>
				{/* With no automations the empty state fills what the templates leave, so it sits
				    in the middle of that space; Radix's inner box has to stretch for that. */}
				<ScrollArea.Viewport className={cn("h-full w-full overscroll-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60", emptyShown && "[&>div]:flex! [&>div]:min-h-full [&>div]:flex-col")} tabIndex={0}>
				<div className={cn("@container pt-4 pr-4 pb-4 pl-(--space-4_5)", emptyShown && "flex flex-1 flex-col")}>
					{actionError ? <p role="alert" className="mb-3 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{actionError}</p> : null}
					{query.isLoading ? <p role="status" className="px-3 py-8 text-center text-sm text-muted-foreground">{t("automations.loading")}</p> : null}
					{query.error ? <p role="alert" className="text-sm text-destructive">{query.error.message}</p> : null}
					{remote.map((host) => host.error ? <p key={host.hostId} role="alert" className="text-sm text-destructive">{hostDisplayName(host.hostId)}: {host.error.message}</p> : null)}
					{cloud.error ? <p role="alert" className="text-sm text-destructive">{cloudAutomationErrorMessage(cloud.error, t)}</p> : null}
					{emptyShown ? (
						<section aria-labelledby="automation-templates">
							<h2 id="automation-templates" className="text-control font-medium text-foreground">{t("automations.templates.title")}</h2>
							<p className="mt-1 mb-3 text-xs text-muted-foreground">{t("automations.templates.description")}</p>
							<TemplateGrid onSelect={openCreate} />
						</section>
					) : null}
					{emptyShown ? (
						<EmptyState
							actions={<Button type="button" size="sm" variant="primary" onClick={() => openCreate()}><Plus aria-hidden="true" className="size-icon-sm" />{t("automations.new")}</Button>}
							className="mt-8 flex-1 justify-center border-t border-border pt-10 pb-8"
							description={t("automations.empty.description")}
							// A failed list keeps its error above; no drawing in a failed state.
							scene={cloud.error || remoteFailed ? undefined : "automations"}
							title={t("automations.empty.title")}
						/>
					) : null}
					{hasAutomations ? (
						<section aria-label={t("automations.title")}>
							<div className="mb-2">
								<div className="flex min-h-control-md items-center gap-2">
									<div role="group" aria-label={t("automations.filter.status")} className="flex min-w-0 items-center gap-1">
										{STATUS_FILTERS.map((value) => (
											<Button key={value} type="button" size="sm" variant="ghost" aria-pressed={status === value} onClick={() => setStatus(value)} className="gap-1.5">
												{t(`automations.filter.${value}`)}{" "}
												<span className="text-caption tabular-nums text-passive">{statusCounts[value]}</span>
											</Button>
										))}
									</div>
									<div className="ms-auto flex shrink-0 items-center gap-0.5">
										<ToolbarSearch label={t("automations.search")} query={search} onQueryChange={setSearch} />
										{projectOptions.length > 1 ? (
											<DropdownMenu>
												<Tooltip>
													<TooltipTrigger asChild>
														<DropdownMenuTrigger asChild>
															<Button type="button" size="icon-sm" variant="quiet" aria-label={filterLabel} data-active={projectId ? "true" : undefined}>
																<Filter aria-hidden="true" className="size-icon-sm" />
															</Button>
														</DropdownMenuTrigger>
													</TooltipTrigger>
													<TooltipContent side="bottom">{filterLabel}</TooltipContent>
												</Tooltip>
												<DropdownMenuContent align="end" className="max-h-96 min-w-52 overflow-y-auto" data-browser-native-overlay="true">
													<DropdownMenuLabel>{t("automations.filter.project")}</DropdownMenuLabel>
													<DropdownMenuRadioGroup value={projectId} onValueChange={setProjectId}>
														<DropdownMenuRadioItem value="">{t("automations.filter.allProjects")}</DropdownMenuRadioItem>
														{projectOptions.map((option) => <DropdownMenuRadioItem key={option.id} value={option.id}><span className="truncate">{option.name}</span></DropdownMenuRadioItem>)}
													</DropdownMenuRadioGroup>
												</DropdownMenuContent>
											</DropdownMenu>
										) : null}
										<DropdownMenu>
											<Tooltip>
												<TooltipTrigger asChild>
													<DropdownMenuTrigger asChild>
														<Button type="button" size="icon-sm" variant="quiet" aria-label={t("automations.sort.label")}>
															<ArrowDownUp aria-hidden="true" className="size-icon-sm" />
														</Button>
													</DropdownMenuTrigger>
												</TooltipTrigger>
												<TooltipContent side="bottom">{t("automations.sort.label")}</TooltipContent>
											</Tooltip>
											<DropdownMenuContent align="end" className="min-w-44" data-browser-native-overlay="true">
												<DropdownMenuRadioGroup value={sort} onValueChange={(value) => setSort(value as SortOrder)}>
													{SORT_ORDERS.map((value) => <DropdownMenuRadioItem key={value} value={value}>{t(`automations.sort.${value}`)}</DropdownMenuRadioItem>)}
												</DropdownMenuRadioGroup>
											</DropdownMenuContent>
										</DropdownMenu>
										<NewAutomationMenu onCreate={openCreate} />
									</div>
								</div>
								{projectId ? (
									<div className="mt-2 flex flex-wrap items-center gap-1.5">
										<FilterChip
											label={t("automations.filter.project")}
											value={projectFilterName}
											removeLabel={t("automations.filter.remove", { filter: `${t("automations.filter.project")}: ${projectFilterName}` })}
											onRemove={() => setProjectId("")}
										/>
									</div>
								) : null}
							</div>
							{visibleAutomations.length > 0 ? (
								<div className="flex flex-col gap-0.5">
									{visibleAutomations.map((entry) => {
										const isSelected = entry.key === selected?.key;
										const onSelect = () => setSelectedId(isSelected ? null : entry.key);
										return entry.cloud
											? <CloudAutomationRow key={entry.key} rowKey={entry.key} item={entry.cloud} projectName={projectName(entry.projectId)} selected={isSelected} onSelect={onSelect} />
											: entry.local ? <AutomationRow key={entry.key} rowKey={entry.key} item={entry.local} projectName={projectName(entry.projectId, entry.hostId)} hostLabel={entry.hostId && hostDisplayName(entry.hostId)} selected={isSelected} onSelect={onSelect} /> : null;
									})}
								</div>
							) : (
								<div className="flex flex-col items-center gap-1 py-16 text-center">
									<p className="text-control font-medium text-foreground">{t("automations.noMatches")}</p>
									<Button variant="quiet" size="sm" onClick={clearFilters}>{t("automations.clearFilters")}</Button>
								</div>
							)}
						</section>
					) : null}
				</div>
				</ScrollArea.Viewport>
				<ScrollArea.Scrollbar orientation="vertical" className="z-10 flex w-2 touch-none select-none p-0.5">
					<ScrollArea.Thumb className="relative flex-1 rounded-full bg-[color-mix(in_srgb,var(--color-scrollbar)_42%,transparent)] hover:bg-[color-mix(in_srgb,var(--color-scrollbar)_56%,transparent)]" />
				</ScrollArea.Scrollbar>
			</ScrollArea.Root>
			{selected?.cloud ? (
				<CloudAutomationDetails key={selected.key} item={selected.cloud} userId={cloud.userId} sessionTerminated={sessionTerminated} projectName={projectName(selected.projectId)} busy={updateCloud.isPending}
					onClose={closeDetails} onEdit={() => setCloudEditTarget({ ...selected.cloud! })} onDelete={() => setDeleteTarget(selected)} onError={setActionError}
					onToggle={(enabled) => updateCloud.mutateAsync({ id: selected.cloud!.id, body: { enabled } })} />
			) : selected?.local ? (
				<AutomationDetails key={selected.key} item={selected.local} hostId={selected.hostId} hostLabel={selected.hostId && hostDisplayName(selected.hostId)} projectName={projectName(selected.projectId, selected.hostId)} busy={update.isPending}
					onClose={closeDetails} onEdit={selected.hostId ? undefined : () => setEditTarget(selected.local ?? null)} onDelete={() => setDeleteTarget(selected)} onToggle={(enabled) => toggle(selected.local!, enabled, selected.hostId)}
					runNowPending={runNow.isPending} onRunNow={() => void runAutomationNow(selected.local!, selected.hostId)} />
			) : null}
			</main>
			<AutomationFormDialog initialTemplateId={createDraft?.template} open={Boolean(createDraft)} workspaces={workspaces} harnesses={harnesses} cloudOrgId={cloud.available ? cloud.orgId : undefined} cloudCalls={cloud.calls} cloudAccountId={cloud.accountId} cloudHarnesses={chatHarnesses} connectedCloudHarnesses={connectedCloudHarnesses} busy={create.isPending || createCloud.isPending} error={create.error?.message ?? cloudAutomationErrorMessage(createCloud.error, t, { harness: createCloud.variables?.harness, saving: true })} onOpenChange={(open) => { if (!open) { setCreateDraft(null); createCloud.reset(); } }} onSubmit={async (input) => {
				if (input.runsOn === "cloud") {
					// A cloud run is unattended: trusted mode, the default time limit.
					const { runsOn: _runsOn, projectId, displayName, prompt, harness, timezone, deleteSessionOnComplete, ...rest } = input;
					await createCloud.mutateAsync({ ...rest, projectId: projectId!, displayName: displayName!, prompt: prompt!, harness: harness!, timezone: timezone!, mode: "trusted", maxRuntimeMinutes: 60, deleteSessionOnComplete: deleteSessionOnComplete ?? true, enabled: true });
				} else {
					const { runsOn: _runsOn, ...body } = input;
					await create.mutateAsync(body as CreateAutomationInput);
				}
				setCreateDraft((current) => current === createDraft ? null : current);
			}} />
			<AutomationFormDialog open={Boolean(editTarget)} automation={editTarget ?? undefined} workspaces={workspaces} harnesses={harnesses} busy={update.isPending} error={update.error?.message ?? null} onOpenChange={(open) => { if (!open) setEditTarget(null); }} onSubmit={async (input) => { if (!editTarget || input.runsOn !== "local") return; const { runsOn: _runsOn, ...body } = input; await update.mutateAsync({ id: editTarget.id, body }); setEditTarget(null); }} />
			<AutomationFormDialog open={Boolean(cloudEditTarget)} cloudAutomation={cloudEditTarget ?? undefined} cloudProjectName={cloudEditTarget ? projectName(cloudEditTarget.projectId) : undefined} cloudOrgId={cloud.orgId} cloudUserId={cloud.userId} cloudHarnesses={chatHarnesses} connectedCloudHarnesses={connectedCloudHarnesses} workspaces={workspaces} harnesses={harnesses} busy={updateCloud.isPending} error={cloudAutomationErrorMessage(updateCloud.error, t, { harness: updateCloud.variables?.body.harness ?? cloudEditTarget?.harness, saving: true })} onOpenChange={(open) => { if (!open) { setCloudEditTarget(null); updateCloud.reset(); } }} onSubmit={async (input) => {
				if (!cloudEditTarget || input.runsOn !== "cloud") return;
				// Only what changed: any change makes the automation run as the editor, so
				// an unchanged save must not rebind it.
				const { runsOn: _runsOn, projectId: _projectId, timezone: _timezone, ...body } = input;
				if (Object.keys(body).length > 0) await updateCloud.mutateAsync({ id: cloudEditTarget.id, body });
				setCloudEditTarget((current) => current === cloudEditTarget ? null : current);
			}} />
			<ConfirmDialog open={Boolean(deleteTarget)} title={t("automations.delete.title")} description={t("automations.delete.description", { name: deleteTarget?.displayName })} confirmLabel={t("automations.delete.confirm")} destructive busy={remove.isPending || removeCloud.isPending} error={deleteTarget?.cloud ? cloudAutomationErrorMessage(removeCloud.error, t) : remove.error?.message ?? null} onOpenChange={(open) => { if (!open) { setDeleteTarget(null); removeCloud.reset(); } }} onConfirm={() => {
				if (!deleteTarget) return;
				if (deleteTarget.cloud) removeCloud.mutate(deleteTarget.cloud.id, { onSuccess: () => setDeleteTarget(null) });
				else if (deleteTarget.local) remove.mutate({ id: deleteTarget.local.id, hostId: deleteTarget.hostId }, { onSuccess: () => setDeleteTarget(null) });
			}} />
		</div>
	);
}

/** The page's one primary action: a blank automation or one of the starters. */
function NewAutomationMenu({ onCreate }: { onCreate: (template?: AutomationTemplateID) => void }) {
	const { t } = useTranslation();
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button type="button" size="sm" variant="primary" className="ms-1">
					{t("automations.new")}
					<ChevronDown aria-hidden="true" className="size-icon-sm" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="menu-keeps-icons min-w-52" data-browser-native-overlay="true">
				<DropdownMenuItem onSelect={() => onCreate()}>
					<Plus aria-hidden="true" className="size-icon-sm" />
					{t("automations.new.scratch")}
				</DropdownMenuItem>
				<DropdownMenuSeparator />
				<DropdownMenuGroup aria-label={t("automations.templates.label")} className="flex flex-col gap-px">
					{AUTOMATION_TEMPLATES.map((template) => {
						const Icon = TEMPLATE_ICONS[template.id];
						return (
							<DropdownMenuItem key={template.id} onSelect={() => onCreate(template.id)}>
								<Icon aria-hidden="true" className="size-icon-sm" />
								{t(`automations.template.${template.id}`)}
							</DropdownMenuItem>
						);
					})}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function TemplateGrid({ onSelect }: { onSelect: (template: StarterTemplateID) => void }) {
	return (
		<div className="grid grid-cols-1 gap-3 @lg:grid-cols-2 @3xl:grid-cols-3">
			{AUTOMATION_TEMPLATES.map((template) => <TemplateTile key={template.id} id={template.id} rrule={template.rrule} onSelect={() => onSelect(template.id)} />)}
		</div>
	);
}

function TemplateTile({ id, rrule, onSelect }: { id: StarterTemplateID; rrule: string; onSelect: () => void }) {
	const { t } = useTranslation();
	const scheduleLabel = useScheduleLabel();
	const Icon = TEMPLATE_ICONS[id];
	return (
		<Pressable aria-label={t(`automations.template.${id}`)} onClick={onSelect}
			className="group flex min-w-0 flex-col items-start gap-4 rounded-lg bg-interactive-hover p-4 text-start hover:bg-interactive-active">
			<Icon aria-hidden="true" className="size-5 shrink-0 text-muted-foreground group-hover:text-foreground" />
			<span className="flex min-w-0 flex-col">
				<span className="text-sm font-medium text-foreground">{t(`automations.template.${id}`)}</span>
				<span className="mt-1 text-pretty text-xs leading-5 text-muted-foreground">{t(`automations.template.${id}.description`)}</span>
				<span className="mt-3 flex items-center gap-1.5 text-caption tabular-nums text-passive">
					<Clock aria-hidden="true" className="size-icon-xs shrink-0" />
					{scheduleLabel(rrule)}
				</span>
			</span>
		</Pressable>
	);
}

/** An automation's or run's state at a glance: failed, paused, has run, or not run yet. */
function StatusMark({ state }: { state: "failed" | "paused" | "ran" | "waiting" }) {
	if (state === "failed") return <CircleAlert aria-hidden="true" className="size-icon-sm shrink-0 text-destructive" />;
	if (state === "paused") return <Pause aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />;
	return <StatusDot state={state} />;
}

/** A run's state as a dot: red when it failed, filled when it ran, hollow while it waits. */
function StatusDot({ state }: { state: "failed" | "ran" | "waiting" }) {
	return (
		<span aria-hidden="true" className="flex size-icon-sm shrink-0 items-center justify-center">
			<span className={cn("size-1.5 rounded-full", state === "failed" ? "bg-destructive" : state === "ran" ? "bg-muted-foreground" : "border border-muted-foreground")} />
		</span>
	);
}

function AutomationRow({ rowKey, item, projectName, hostLabel, selected, onSelect }: { rowKey: string; item: Automation; projectName: string; hostLabel?: string; selected: boolean; onSelect: () => void }) {
	const { t, i18n } = useTranslation();
	const locale = i18n.resolvedLanguage;
	const scheduleLabel = useScheduleLabel();
	const failed = item.enabled && item.latestRun?.status === "failed";
	const failedAt = item.latestRun?.finishedAt ?? item.latestRun?.scheduledFor;
	return <article>
		<Pressable id={automationRowId(rowKey)} aria-expanded={selected} aria-controls={selected ? AUTOMATION_DETAILS_ID : undefined} onClick={onSelect}
			className={cn("flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-2.5 text-start", selected ? "bg-interactive-hover" : "hover:bg-interactive-hover")}>
			<StatusMark state={!item.enabled ? "paused" : failed ? "failed" : item.latestRun ? "ran" : "waiting"} />
			<div className="min-w-0 flex-1">
				<h2 className="flex min-w-0 items-center gap-1.5 text-control font-medium leading-5 text-foreground">
					<span className="truncate">{item.displayName}</span>
					{hostLabel ? <>{" "}<HostMark label={hostLabel} className="max-w-1/2 text-caption font-normal" /></> : null}
				</h2>
				<p className="flex min-w-0 items-center gap-1.5 text-caption leading-5 text-muted-foreground">
					<span className="truncate">{item.trigger === "call" ? t("automations.whenCalled") : scheduleLabel(item.rrule)}</span>
					<span aria-hidden="true" className="text-passive">·</span>
					<span className="truncate">{projectName}</span>
				</p>
			</div>
			<span className={cn("sr-only shrink-0 text-caption tabular-nums @md:not-sr-only", failed ? "text-destructive" : item.enabled ? "text-foreground" : "text-muted-foreground")}>
				{!item.enabled
					? t("automations.paused")
					: failed && failedAt
						? t("automations.failedOn", { date: new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(new Date(failedAt)) })
						: item.nextRunAt && item.trigger !== "call" ? displayRelativeTime(new Date(item.nextRunAt), t, locale) : null}
			</span>
		</Pressable>
	</article>;
}

function HostMark({ label, className }: { label: string; className: string }) {
	return (
		<span className={cn("flex min-w-0 shrink items-center gap-1 text-muted-foreground", className)}>
			<Monitor aria-hidden="true" className="size-icon-xs shrink-0" />
			<span className="truncate">{label}</span>
		</span>
	);
}

/** A cloud automation's latest run did not finish: it failed or reached its time limit. */
function cloudRunFailed(status: string | undefined) {
	return status === "failed" || status === "timed_out";
}

/**
 * A run's status and reason as one accessible name, with the status said once:
 * a reason that already leads with it ("Skipped: the previous run was still
 * going.") stands alone; any other reason follows the status.
 */
function runStatusLabel(status: string, reason: string) {
	const lead = reason.split(/[:：]/, 1)[0]?.trim() ?? "";
	return lead.localeCompare(status, undefined, { sensitivity: "accent" }) === 0 ? reason : `${status}: ${reason}`;
}

/** A schedule as a person reads it, with the automation's timezone when it is not this computer's (the organization shares it). */
function useCloudScheduleLabel() {
	const { t } = useTranslation();
	const scheduleLabel = useScheduleLabel();
	return (item: Pick<CloudAutomation, "rrule" | "timezone" | "trigger">) => item.trigger === "call"
		? t("automations.whenCalled")
		: item.timezone === localTimezone()
		? scheduleLabel(item.rrule)
		: t("automations.cloud.scheduleInZone", { schedule: scheduleLabel(item.rrule), timezone: item.timezone });
}

/** An AO Cloud automation's row: as a local one's, with the AO Cloud mark. */
function CloudAutomationRow({ rowKey, item, projectName, selected, onSelect }: { rowKey: string; item: CloudAutomation; projectName: string; selected: boolean; onSelect: () => void }) {
	const { t, i18n } = useTranslation();
	const locale = i18n.resolvedLanguage;
	const scheduleLabel = useCloudScheduleLabel();
	const latest = cloudAutomationActiveRun(item) ?? item.latestRun;
	const failed = item.enabled && cloudRunFailed(latest?.status);
	const failedAt = latest?.finishedAt ?? latest?.scheduledFor;
	return <article>
		<Pressable id={automationRowId(rowKey)} aria-expanded={selected} aria-controls={selected ? AUTOMATION_DETAILS_ID : undefined} onClick={onSelect}
			className={cn("flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-2.5 text-start", selected ? "bg-interactive-hover" : "hover:bg-interactive-hover")}>
			<StatusMark state={!item.enabled ? "paused" : failed ? "failed" : latest ? "ran" : "waiting"} />
			<div className="min-w-0 flex-1">
				<h2 className="flex min-w-0 items-center gap-1.5 text-control font-medium leading-5 text-foreground">
					<span className="truncate">{item.displayName}</span>{" "}
					<span className="flex shrink-0 items-center gap-1 text-caption font-normal text-muted-foreground"><Cloud aria-hidden="true" className="size-icon-xs" />{t("automations.cloud.badge")}</span>
				</h2>
				<p className="flex min-w-0 items-center gap-1.5 text-caption leading-5 text-muted-foreground">
					<span className="truncate">{scheduleLabel(item)}</span>
					<span aria-hidden="true" className="text-passive">·</span>
					<span className="truncate">{projectName}</span>
				</p>
			</div>
			<span className={cn("sr-only shrink-0 text-caption tabular-nums @md:not-sr-only", failed ? "text-destructive" : item.enabled ? "text-foreground" : "text-muted-foreground")}>
				{!item.enabled
					? t("automations.paused")
					: failed && failedAt
						? t("automations.failedOn", { date: new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(new Date(failedAt)) })
						: item.nextRunAt ? displayRelativeTime(new Date(item.nextRunAt), t, locale) : null}
			</span>
		</Pressable>
	</article>;
}

const AUTOMATION_DETAILS_ID = "automation-details";
const automationRowId = (id: string) => `automation-row-${id}`;
const DETAILS_WIDTH_VAR = "--automation-details-w";
const DETAILS_DEFAULT_WIDTH_PX = 400;
const DETAILS_MIN_WIDTH_PX = 340;
const DETAILS_MAX_WIDTH_PX = 640;
/** Room the list keeps beside the details: its whole toolbar, project filter included. The aside's max-w repeats it. */
const DETAILS_LIST_MIN_WIDTH_PX = 480;
/** Runs shown at first, and how many more each Show more adds. */
const RUNS_PAGE_SIZE = 5;

/**
 * The selected automation's panel beside the list, local or AO Cloud: beside
 * the list when there is room, at the width its handle sets; in its place in a
 * narrow window, closed with the X that closeRef names.
 */
function DetailsPanel({ label, closeRef, children }: { label: string; closeRef: RefObject<HTMLButtonElement | null>; children: ReactNode }) {
	const asideRef = useRef<HTMLElement>(null);
	// A narrow window hides the list, and the row that had focus with it, so focus moves into the panel.
	useEffect(() => {
		const list = asideRef.current?.previousElementSibling;
		if (list && window.getComputedStyle(list).display === "none") closeRef.current?.focus();
	}, []);
	const getResizeTargets = useCallback(() => [asideRef.current], []);
	// At most DETAILS_MAX_WIDTH_PX, and never so wide that the list loses its minimum.
	const maxWidth = useCallback(() => {
		const page = asideRef.current?.parentElement;
		if (!page || page.clientWidth <= 0) return DETAILS_MAX_WIDTH_PX;
		return Math.max(DETAILS_MIN_WIDTH_PX, Math.min(DETAILS_MAX_WIDTH_PX, page.clientWidth - DETAILS_LIST_MIN_WIDTH_PX));
	}, []);
	const { onPointerDown, onDoubleClick } = useResizable({
		cssVar: DETAILS_WIDTH_VAR,
		getCssTargets: getResizeTargets,
		storageKey: "ao.automations.detailsWidthPx",
		defaultWidth: DETAILS_DEFAULT_WIDTH_PX,
		min: DETAILS_MIN_WIDTH_PX,
		max: maxWidth,
		edge: "left",
		reclampOnWindowResize: true,
	});
	return (
		<aside ref={asideRef} id={AUTOMATION_DETAILS_ID} aria-label={label}
			className="relative flex min-h-0 flex-1 flex-col @3xl/automations:w-(--automation-details-w) @3xl/automations:max-w-[max(340px,calc(100%-480px))] @3xl/automations:flex-none @3xl/automations:border-s @3xl/automations:border-border">
			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="flex flex-col gap-6 p-4">{children}</div>
			</div>
			{/* Outside the scroller so it spans the panel's full height; a narrow window has nothing beside it to resize against. */}
			<ResizeHandle side="left" edge={() => asideRef.current} className="hidden @3xl/automations:block" data-testid="automation-details-resize-handle" onPointerDown={onPointerDown} onDoubleClick={onDoubleClick} />
		</aside>
	);
}

/** The details' prompt, clamped to four lines with Show full prompt when they cut it short. */
function DetailsPrompt({ prompt }: { prompt: string }) {
	const { t } = useTranslation();
	const promptRef = useRef<HTMLParagraphElement>(null);
	const [promptOpen, setPromptOpen] = useState(false);
	const [promptClipped, setPromptClipped] = useState(false);
	// Offer the full prompt only when the four clamped lines cut it short.
	useLayoutEffect(() => {
		const element = promptRef.current;
		if (element && !promptOpen) setPromptClipped(element.scrollHeight > element.clientHeight);
	}, [prompt, promptOpen]);
	return (
		<section className="flex flex-col gap-1">
			<h3 className={FORM_CAPTION_CLASS}>{t("automations.field.prompt")}</h3>
			<p ref={promptRef} className={cn("whitespace-pre-wrap text-sm leading-6 text-foreground", !promptOpen && "line-clamp-4")}>{prompt}</p>
			{promptClipped ? (
				<Button type="button" size="sm" variant="quiet" className="-ms-2.5 self-start" onClick={() => setPromptOpen(!promptOpen)}>
					{t(promptOpen ? "automations.details.showLess" : "automations.details.showFullPrompt")}
				</Button>
			) : null}
		</section>
	);
}

function RunNowButton({ name, running, pending, onRun }: { name: string; running: boolean; pending: boolean; onRun: () => void }) {
	const { t } = useTranslation();
	const button = (
		<Button type="button" size="sm" variant="secondary" aria-label={t("automations.cloud.runNow.aria", { name })} disabled={running || pending} onClick={onRun}>
			<Play aria-hidden="true" className="size-icon-sm" />
			{t("automations.cloud.runNow")}
		</Button>
	);
	if (!running && !pending) return button;
	return (
		// The button names itself; a tooltip only says why it is off (DESIGN.md).
		// A disabled button takes no pointer or focus, so a focusable wrapper
		// carries that tooltip (Radix's disabled-trigger pattern).
		<Tooltip>
			<TooltipTrigger asChild>
				<span tabIndex={0} className="inline-flex rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60">{button}</span>
			</TooltipTrigger>
			<TooltipContent side="bottom">{t(running ? "automations.cloud.runNow.running" : "automations.runStatus.starting")}</TooltipContent>
		</Tooltip>
	);
}

/** The selected automation beside the list: its actions, schedule, runs and prompt. */
function AutomationDetails({ item, hostId, hostLabel, projectName, busy, runNowPending, onClose, onEdit, onDelete, onToggle, onRunNow }: { item: Automation; hostId?: HostId; hostLabel?: string; projectName: string; busy: boolean; runNowPending: boolean; onClose: () => void; onEdit?: () => void; onDelete: () => void; onToggle: (enabled: boolean) => Promise<void>; onRunNow: () => void }) {
	const runs = useAutomationRuns(item.id, hostId);
	const navigate = useNavigate();
	const openSession = (sessionId: string) => void navigate(hostId ? sessionNavigateTarget(item.projectId, sessionId, hostId) : { to: "/sessions/$sessionId", params: { sessionId } });
	const { t, i18n } = useTranslation();
	const locale = i18n.resolvedLanguage;
	const scheduleLabel = useScheduleLabel();
	// Runs of one automation never overlap, so a due occurrence waits for the active one.
	// The two are read apart, so a run that started between the reads can be both: it waits for nothing.
	const blockingRun = item.enabled && item.latestRun?.status === "pending" && item.activeRun?.id !== item.latestRun.id ? item.activeRun : undefined;
	const blockingSessionId = blockingRun?.sessionId;
	const runOpen = Boolean(item.activeRun) || (item.latestRun?.status === "pending" && (item.enabled || Boolean(item.latestRun.manual)));
	const closeRef = useRef<HTMLButtonElement>(null);
	const [visibleRuns, setVisibleRuns] = useState(RUNS_PAGE_SIZE);
	return (
		<DetailsPanel label={item.displayName} closeRef={closeRef}>
				<header className="flex flex-col gap-3">
					<div className="flex items-start gap-2">
						<div className="min-w-0 flex-1">
							<h2 className="truncate text-subtitle font-semibold leading-6 text-foreground">{item.displayName}</h2>
							<p className="truncate text-xs text-muted-foreground">{projectName} · {item.harness ? agentLabel(item.harness) : t("automations.projectDefault")}</p>
							{hostLabel ? <HostMark label={hostLabel} className="text-xs" /> : null}
						</div>
						<CloseButton ref={closeRef} aria-label={t("common.close")} onClick={onClose} />
					</div>
					<div className="flex items-center gap-1">
						{item.trigger === "call" ? null : <RunNowButton name={item.displayName} running={runOpen} pending={runNowPending} onRun={onRunNow} />}
						{onEdit ? (
							<Button type="button" size="sm" variant="secondary" aria-label={t("automations.edit.aria", { name: item.displayName })} onClick={onEdit}>
								<Pencil aria-hidden="true" className="size-icon-sm" />
								{t("automations.details.edit")}
							</Button>
						) : null}
						<Button type="button" size="sm" variant="quiet" aria-label={t("automations.delete.aria", { name: item.displayName })} onClick={onDelete}>
							<Trash2 aria-hidden="true" className="size-icon-sm" />
							{t("automations.details.delete")}
						</Button>
						<span aria-hidden="true" className="ms-auto text-xs text-muted-foreground">{t(item.enabled ? "automations.details.on" : "automations.details.off")}</span>
						<Switch checked={item.enabled} disabled={busy} aria-label={t(item.enabled ? "automations.disable" : "automations.enable", { name: item.displayName })} onCheckedChange={(checked) => void onToggle(checked)} />
					</div>
				</header>
				<section className="flex flex-col gap-1">
					<h3 className={FORM_CAPTION_CLASS}>{t("automations.field.schedule")}</h3>
					{item.trigger === "call" ? (
						<>
							<p className="text-sm text-foreground">{t("automations.whenCalled")}</p>
							{hostId ? null : <HookAddress hookKey={item.hookKey} />}
						</>
					) : (
						<>
							<p className="text-sm text-foreground">
								{scheduleLabel(item.rrule)}
								<span aria-hidden="true" className="text-passive"> · </span>
								<span className="text-muted-foreground">{item.timezone}</span>
							</p>
							<p className="text-xs tabular-nums text-muted-foreground">
								{item.enabled ? t("automations.nextRunAt", { time: item.nextRunAt ? displayRelativeTime(new Date(item.nextRunAt), t, locale) : "—" }) : t("automations.paused")}
							</p>
							{blockingRun ? (
								<div className="flex min-w-0 items-center gap-1 text-xs tabular-nums text-muted-foreground">
									<span className="min-w-0 truncate">{t("automations.waitingForRun", { time: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(blockingRun.scheduledFor)) })}</span>
									{blockingSessionId ? (
										<Button type="button" size="icon-xs" variant="quiet" aria-label={t("automations.runs.openSession")} onClick={() => openSession(blockingSessionId)}>
											<ArrowUpRight aria-hidden="true" className="size-icon-sm" />
										</Button>
									) : null}
								</div>
							) : null}
						</>
					)}
				</section>
				<section className="flex flex-col gap-1">
					<h3 className={FORM_CAPTION_CLASS}>{t("automations.field.eachRun")}</h3>
					<p className="text-sm text-foreground">{t(item.continueSession ? "automations.eachRun.continue" : "automations.eachRun.fresh")}</p>
				</section>
				{runs.error || runs.data?.length ? (
					<section className="flex flex-col gap-1">
						<h3 className={FORM_CAPTION_CLASS}>{t("automations.runs.title")}</h3>
						{runs.error ? (
							<p role="alert" className="py-2 text-xs text-destructive">{runs.error.message}</p>
						) : runs.data?.length ? (
							<>
								<ul className="divide-y divide-border">
									{runs.data.slice(0, visibleRuns).map((run) => {
										const failed = run.status === "failed";
										const duration = run.status === "completed" && run.startedAt && run.finishedAt ? formatDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt)) : null;
										const status = duration ?? t(`automations.runStatus.${run.status}`, { defaultValue: run.status });
										const statusClass = cn("shrink-0 text-xs tabular-nums", failed ? "text-destructive" : "text-muted-foreground");
										return (
											<li key={run.id} className="flex min-h-9 items-center gap-2.5 py-1.5">
												<StatusDot state={failed ? "failed" : run.status === "completed" ? "ran" : "waiting"} />
												<p className="min-w-0 flex-1 truncate text-sm tabular-nums text-foreground">
													{displayRelativeTime(new Date(run.scheduledFor), t, locale)}
													{run.manual ? <span className="ms-2 text-xs text-muted-foreground">{t("automations.cloud.manual")}</span> : null}
												</p>
												{run.errorMessage ? (
													// The error stays one hover or focus away, so a long message never stretches the row.
													<Tooltip>
														<TooltipTrigger asChild>
															<Pressable type="button" aria-label={`${status}: ${run.errorMessage}`} className={cn("text-center", GHOST_PILL_CLASS, statusClass, "-mx-1.5 inline-flex h-control-sm items-center gap-1 rounded-md px-1.5 outline-none")}>
																{status}
																<CircleAlert aria-hidden="true" className="size-icon-sm text-destructive" />
															</Pressable>
														</TooltipTrigger>
														<TooltipContent side="left" className="max-w-72 break-words">{run.errorMessage}</TooltipContent>
													</Tooltip>
												) : (
													<span className={statusClass}>{status}</span>
												)}
												{run.sessionId ? (
													<Button type="button" size="icon-xs" variant="quiet" aria-label={t("automations.runs.openSession")} onClick={() => openSession(run.sessionId!)}>
														<ArrowUpRight aria-hidden="true" className="size-icon-sm" />
													</Button>
												) : null}
											</li>
										);
									})}
								</ul>
								{runs.data.length > visibleRuns ? (
									<Button type="button" size="sm" variant="quiet" className="-ms-2.5 self-start" onClick={() => setVisibleRuns(visibleRuns + RUNS_PAGE_SIZE)}>
										{t("automations.runs.showMore")}
									</Button>
								) : null}
							</>
						) : null}
					</section>
				) : null}
				<DetailsPrompt prompt={item.prompt} />
		</DetailsPanel>
	);
}

/**
 * An AO Cloud automation's details: as a local one's, plus who it runs as,
 * Run now and notifications, its branch, and its runs' sessions. The whole
 * organization sees it and may run it now; only the person it runs as, its
 * creator and admins change it (canEdit).
 */
function CloudAutomationDetails({ item, userId, sessionTerminated, projectName, busy, onClose, onEdit, onDelete, onToggle, onError }: { item: CloudAutomation; userId?: string; sessionTerminated: ReadonlyMap<string, boolean>; projectName: string; busy: boolean; onClose: () => void; onEdit: () => void; onDelete: () => void; onToggle: (enabled: boolean) => Promise<unknown>; onError: (message: string | null) => void }) {
	const runs = useCloudAutomationRuns(item.id);
	const runNow = useRunCloudAutomationNow();
	const subscribe = useSubscribeCloudAutomation();
	const navigate = useNavigate();
	const { t, i18n } = useTranslation();
	const locale = i18n.resolvedLanguage;
	const scheduleLabel = useScheduleLabel();
	const closeRef = useRef<HTMLButtonElement>(null);
	const [visibleRuns, setVisibleRuns] = useState(RUNS_PAGE_SIZE);
	const runAs = item.runAs.displayName || item.runAs.email || t("automations.cloud.runAsUnknown");
	const latestError = item.latestRun ? cloudRunErrorMessage(item.latestRun, t) : undefined;
	const called = item.trigger === "call";
	const activeRun = cloudAutomationActiveRun(item);
	const history = runs.data ?? [];
	const calls = called && activeRun && !history.some((run) => run.id === activeRun.id)
		? [activeRun, ...history]
		: history;
	const activeStatus = called
		? (["running", "starting", "pending"] as const).find((status) => calls.some((run) => run.status === status))
		: activeRun && "running";
	async function act(action: () => Promise<unknown>) {
		onError(null);
		try { await action(); } catch (error) { onError(cloudAutomationErrorMessage(error, t, { harness: item.harness })); }
	}
	// Turning it on makes it run as whoever turned it on (the contract's
	// updateAutomation), so an editor who is not its run-as person is told
	// before and after.
	const turnOnRebinds = !item.enabled && item.canEdit && Boolean(userId) && item.runAs.userId !== userId;
	async function toggle(enabled: boolean) {
		onError(null);
		try {
			await onToggle(enabled);
		} catch (error) {
			onError(enabled && turnOnRebinds && error instanceof CloudCpError && error.code === "agent_provider_required"
				? t("automations.cloud.error.turnOnNeedsLogin", { agent: agentLabel(item.harness) })
				: cloudAutomationErrorMessage(error, t, { harness: item.harness, saving: enabled }) ?? t("automations.updateError"));
		}
	}
	const toggleSwitch = <Switch checked={item.enabled} disabled={busy || !item.canEdit} aria-label={t(item.enabled ? "automations.disable" : "automations.enable", { name: item.displayName })} onCheckedChange={(checked) => void toggle(checked)} />;
	return (
		<DetailsPanel label={item.displayName} closeRef={closeRef}>
			<header className="flex flex-col gap-3">
				<div className="flex items-start gap-2">
					<div className="min-w-0 flex-1">
						<h2 className="truncate text-subtitle font-semibold leading-6 text-foreground">{item.displayName}</h2>
						<p className="truncate text-xs text-muted-foreground">{projectName} · {agentLabel(item.harness)}</p>
						<p className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
							<Cloud aria-hidden="true" className="size-icon-xs shrink-0" />
							<span className="shrink-0">{t("automations.cloud.badge")}</span>
							<span aria-hidden="true" className="text-passive">·</span>
							<span className="truncate">{t("automations.cloud.runsAs", { name: runAs })}</span>
						</p>
					</div>
					<CloseButton ref={closeRef} aria-label={t("common.close")} onClick={onClose} />
				</div>
				<div className="flex flex-wrap items-center gap-1">
					{called ? null : <RunNowButton name={item.displayName} running={Boolean(activeRun)} pending={runNow.isPending} onRun={() => void act(() => runNow.mutateAsync(item.id))} />}
					{item.canEdit ? (
						<>
							<Button type="button" size="sm" variant="secondary" aria-label={t("automations.edit.aria", { name: item.displayName })} onClick={onEdit}>
								<Pencil aria-hidden="true" className="size-icon-sm" />
								{t("automations.details.edit")}
							</Button>
							<Button type="button" size="sm" variant="quiet" aria-label={t("automations.delete.aria", { name: item.displayName })} onClick={onDelete}>
								<Trash2 aria-hidden="true" className="size-icon-sm" />
								{t("automations.details.delete")}
							</Button>
						</>
					) : null}
					<Tooltip>
						<TooltipTrigger asChild>
							<Button type="button" size="icon-sm" variant="quiet" aria-label={t("automations.cloud.subscribe", { name: item.displayName })} aria-pressed={item.subscribed} disabled={subscribe.isPending} onClick={() => void act(() => subscribe.mutateAsync({ id: item.id, subscribed: !item.subscribed }))}>
								{item.subscribed ? <BellRing aria-hidden="true" className="size-icon-sm" /> : <Bell aria-hidden="true" className="size-icon-sm" />}
							</Button>
						</TooltipTrigger>
						<TooltipContent side="bottom">{t(item.subscribed ? "automations.cloud.unsubscribe.tooltip" : "automations.cloud.subscribe.tooltip")}</TooltipContent>
					</Tooltip>
					<span aria-hidden="true" className="ms-auto text-xs text-muted-foreground">{t(item.enabled ? "automations.details.on" : "automations.details.off")}</span>
					{turnOnRebinds ? (
						<Tooltip>
							<TooltipTrigger asChild>{toggleSwitch}</TooltipTrigger>
							<TooltipContent side="bottom">{t("automations.cloud.turnOnRebinds", { agent: agentLabel(item.harness) })}</TooltipContent>
						</Tooltip>
					) : toggleSwitch}
				</div>
				{latestError ? <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{latestError}</p> : null}
			</header>
			<section className="flex flex-col gap-1">
				<h3 className={FORM_CAPTION_CLASS}>{t("automations.field.schedule")}</h3>
				{called ? (
					<>
						<p className="text-sm text-foreground">{t("automations.whenCalled")}</p>
						{item.hookUrl ? <HookUrl url={item.hookUrl} /> : null}
					</>
				) : (
					<p className="text-sm text-foreground">
						{scheduleLabel(item.rrule)}
						<span aria-hidden="true" className="text-passive"> · </span>
						<span className="text-muted-foreground">{item.timezone}</span>
					</p>
				)}
				{/* A run in flight leads, even when an occurrence skipped since is the latest run. */}
				{activeStatus ? <p className="text-xs text-foreground">{t(`automations.runStatus.${activeStatus}`)}</p> : null}
				{called && item.enabled ? null : (
					<p className="text-xs tabular-nums text-muted-foreground">
						{item.enabled
							? t("automations.nextRunAt", { time: item.nextRunAt ? displayRelativeTime(new Date(item.nextRunAt), t, locale) : "—" })
							: item.disabledReason || t("automations.paused")}
					</p>
				)}
				{called ? null : <p className="text-xs text-muted-foreground">{t("automations.cloud.branch")}: <span className="font-mono text-foreground">{item.branch}</span></p>}
			</section>
			{called ? null : (
				<section className="flex flex-col gap-1">
					<h3 className={FORM_CAPTION_CLASS}>{t("automations.field.eachRun")}</h3>
					<p className="text-sm text-foreground">{t(item.deleteSessionOnComplete ? "automations.eachRun.fresh" : "automations.eachRun.continue")}</p>
				</section>
			)}
			{runs.error || runs.data?.length ? (
				<section className="flex flex-col gap-1">
					<h3 className={FORM_CAPTION_CLASS}>{t("automations.runs.title")}</h3>
					{runs.error ? (
						<p role="alert" className="py-2 text-xs text-destructive">{cloudAutomationErrorMessage(runs.error, t)}</p>
					) : runs.data?.length ? (
						<>
							<ul className="divide-y divide-border">
								{runs.data.slice(0, visibleRuns).map((run) => {
									const failed = cloudRunFailed(run.status);
									const duration = run.status === "completed" && run.startedAt && run.finishedAt ? formatDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt)) : null;
									const status = duration ?? t(`automations.runStatus.${run.status}`, { defaultValue: run.status });
									const statusClass = cn("shrink-0 text-xs tabular-nums", failed ? "text-destructive" : "text-muted-foreground");
									const runError = cloudRunErrorMessage(run, t);
									const sessionId = run.sessionId;
									// An ended session is still readable (and restorable), never live. The
									// session list says which have ended; one it does not carry ended with
									// its settled run only when the automation deletes its runs' sessions.
									// Otherwise the session stays, paused, and the next run continues in it.
									const sessionEnded = Boolean(sessionId) && (sessionTerminated.get(sessionId!) ?? (!isCloudRunInFlight(run) && item.deleteSessionOnComplete));
									return (
										<li key={run.id} data-testid="automation-run" data-session={sessionId} className="flex min-h-9 items-center gap-2.5 py-1.5">
											<StatusDot state={failed ? "failed" : run.status === "completed" ? "ran" : "waiting"} />
											<p className="min-w-0 flex-1 truncate text-sm tabular-nums text-foreground">
												{displayRelativeTime(new Date(run.scheduledFor), t, locale)}
												{run.trigger === "manual" ? <span className="ms-2 text-xs text-muted-foreground">{t("automations.cloud.manual")}</span> : null}
												{sessionEnded ? <span className="ms-2 text-xs text-muted-foreground">{t("automations.cloud.sessionEnded")}</span> : null}
											</p>
											{runError ? (
												// The reason stays one hover or focus away, so a long message never stretches the row.
												<Tooltip>
													<TooltipTrigger asChild>
														<Pressable type="button" aria-label={runStatusLabel(status, runError)} className={cn("text-center", GHOST_PILL_CLASS, statusClass, "-mx-1.5 inline-flex h-control-sm items-center gap-1 rounded-md px-1.5 outline-none")}>
															{status}
															<CircleAlert aria-hidden="true" className={cn("size-icon-sm", failed ? "text-destructive" : "text-muted-foreground")} />
														</Pressable>
													</TooltipTrigger>
													<TooltipContent side="left" className="max-w-72">{runError}</TooltipContent>
												</Tooltip>
											) : (
												<span className={statusClass}>{status}</span>
											)}
											{sessionId ? (
												<Button type="button" size="icon-xs" variant="quiet" aria-label={t(sessionEnded ? "automations.cloud.viewSession" : "automations.runs.openSession")} onClick={() => void navigate(sessionNavigateTarget(item.projectId, sessionId))}>
													<ArrowUpRight aria-hidden="true" className="size-icon-sm" />
												</Button>
											) : null}
										</li>
									);
								})}
							</ul>
							{runs.data.length > visibleRuns ? (
								<Button type="button" size="sm" variant="quiet" className="-ms-2.5 self-start" onClick={() => setVisibleRuns(visibleRuns + RUNS_PAGE_SIZE)}>
									{t("automations.runs.showMore")}
								</Button>
							) : null}
						</>
					) : null}
				</section>
			) : null}
			<DetailsPrompt prompt={item.prompt} />
		</DetailsPanel>
	);
}

type WorkspaceOption = { id: string; name: string; kind?: string; standaloneAgent?: boolean; cloudOrgId?: string; shared?: unknown };
/** A cloud automation's create, or only the fields an edit changed. */
type CloudAutomationFormSubmit = {
	runsOn: "cloud";
	projectId?: string;
	timezone?: string;
	displayName?: string;
	prompt?: string;
	harness?: CloudAutomation["harness"];
	/** The model a run starts on; empty runs the agent's default. */
	model?: string;
	reasoningEffort?: CloudAutomationEffort;
	rrule?: string;
	deleteSessionOnComplete?: boolean;
	trigger?: "call";
	hookSecret?: string;
	hookSignatureHeader?: string;
	hookFilters?: string[];
	hookDedupeKey?: string;
};
type CloudAutomationEffort = NonNullable<CloudCpUpdateAutomationRequest["reasoningEffort"]>;
/** The control plane's reasoning efforts: "default" is the picker's empty choice (the model's own). */
const CLOUD_AUTOMATION_EFFORTS: ReadonlySet<string> = new Set<CloudAutomationEffort>(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
function cloudAutomationEffort(effort: string): CloudAutomationEffort {
	return CLOUD_AUTOMATION_EFFORTS.has(effort) ? effort as CloudAutomationEffort : "default";
}
type AutomationFormSubmit = CloudAutomationFormSubmit | {
	/** Where the automation runs: this computer's daemon. */
	runsOn: "local";
	templateId?: AutomationTemplateID;
	useCase?: AutomationUseCase;
	projectId?: string;
	displayName: string;
	prompt: string;
	kind?: "worker" | "orchestrator";
	harness?: string;
	model?: string;
	mode?: string;
	effort?: string;
	timezone?: string;
	rrule?: string;
	trigger?: "schedule" | "call";
	hookSecret?: string;
	hookSignatureHeader?: string;
	hookFilters?: string[];
	hookDedupeKey?: string;
	continueSession?: boolean;
};
type AutomationFormDialogProps = {
	open: boolean;
	initialTemplateId?: AutomationTemplateID;
	automation?: Automation;
	/** A cloud automation being edited. */
	cloudAutomation?: CloudAutomation;
	/** The edited cloud automation's project as the list names it (Project not found once deleted). */
	cloudProjectName?: string;
	/** The organization whose cloud projects may run automations; unset when AO Cloud automations are not offered. */
	cloudOrgId?: string;
	cloudCalls?: boolean;
	cloudAccountId?: string;
	/** The signed-in Cloud user; editing an automation that runs as someone else makes it run as them. */
	cloudUserId?: string;
	/** Harnesses AO Cloud runs in Chat (`/me` chatHarnesses). */
	cloudHarnesses?: string[];
	/** Harnesses the user has a valid AO Cloud login for; unset while loading. */
	connectedCloudHarnesses?: string[];
	workspaces: WorkspaceOption[];
	harnesses: AgentReadinessSnapshot[];
	busy: boolean;
	error: string | null;
	onOpenChange: (open: boolean) => void;
	onSubmit: (input: AutomationFormSubmit) => Promise<void>;
};

type AutomationField = "projectId" | "name" | "prompt" | "time" | "hour" | "minute" | "monthDay";
type AutomationValidationErrors = Partial<Record<AutomationField, string>>;

const AUTOMATION_FIELD_IDS: Record<AutomationField, string> = {
	projectId: "automation-project",
	name: "automation-name",
	prompt: "automation-prompt",
	time: "automation-time",
	hour: "automation-hour",
	minute: "automation-minute",
	monthDay: "automation-month-day",
};

function AutomationFormDialog({
	open,
	initialTemplateId = "custom",
	automation,
	cloudAutomation,
	cloudProjectName,
	cloudOrgId,
	cloudCalls = false,
	cloudAccountId,
	cloudUserId,
	cloudHarnesses,
	connectedCloudHarnesses,
	workspaces,
	harnesses,
	busy,
	error,
	onOpenChange,
	onSubmit,
}: AutomationFormDialogProps) {
	const { t, i18n } = useTranslation();
	const { settings } = useSettings();
	const edited = automation ?? cloudAutomation;
	const editing = Boolean(edited);
	const timezone = edited?.timezone || localTimezone();
	// Runs on: this computer's daemon, or AO Cloud (with a Cloud project; the
	// Scratchpad is this computer's, so it is a local choice only).
	const [cloudDraft, setCloudDraft] = useState<{ accountId?: string; orgId?: string } | null>(null);
	const isCloud = Boolean(cloudAutomation || cloudDraft);
	const [projectId, setProjectId] = useState("");
	const projectDefaults = useProjectWorkerDefaults(open && !isCloud ? daemonProjectId(automation?.projectId || projectId) : "");
	const projectDefaultWorker = projectDefaults.harness;
	const [name, setName] = useState("");
	const nameRef = useRef<HTMLInputElement>(null);
	const projectRef = useRef<HTMLButtonElement>(null);
	const [prompt, setPrompt] = useState("");
	const [draftTemplateId, setDraftTemplateId] = useState<AutomationTemplateID>(initialTemplateId);
	const templateId = automation?.templateId ?? draftTemplateId;
	const template = AUTOMATION_TEMPLATES.find((item) => item.id === templateId);
	const [harness, setHarness] = useState("");
	const [model, setModel] = useState("");
	const [mode, setMode] = useState("");
	const [effort, setEffort] = useState("");
	const [continueSession, setContinueSession] = useState(false);
	const [modelValid, setModelValid] = useState(true);
	// Whether the person picked a cloud automation's agent, model or effort: the
	// picker clearing a saved effort on its own is no change, so an untouched
	// save sends no tuning (any change rebinds who it runs as).
	const [cloudTuningTouched, setCloudTuningTouched] = useState(false);
	const [schedule, setSchedule] = useState<ScheduleFields>(() => ({
		preset: "daily",
		time: nowLocalHHMM(),
		customFrequency: "monthly",
		monthDay: "1",
		weekday: "MO",
		hour: "9",
		minute: "0",
		legacyRaw: null,
	}));
	const [initialSchedule, setInitialSchedule] = useState<ScheduleFields | null>(null);
	const [calling, setCalling] = useState(false);
	const [hookSecret, setHookSecret] = useState("");
	const [hookHeader, setHookHeader] = useState("");
	const [hookFilters, setHookFilters] = useState("");
	const [hookDedupeKey, setHookDedupeKey] = useState("");
	const [validationErrors, setValidationErrors] = useState<AutomationValidationErrors>({});

	useLayoutEffect(() => {
		if (!cloudDraft || (cloudDraft.accountId === cloudAccountId && cloudDraft.orgId === cloudOrgId)) return;
		setCloudDraft(null);
		setHookSecret("");
		setProjectId("");
		if (open) onOpenChange(false);
	}, [cloudDraft, cloudAccountId, cloudOrgId, open, onOpenChange]);

	function patchSchedule(patch: Partial<ScheduleFields>) {
		setSchedule((current) => {
			const clearsLegacy = Object.keys(patch).some((key) => key !== "legacyRaw");
			return {
				...current,
				...patch,
				legacyRaw: patch.legacyRaw !== undefined ? patch.legacyRaw : clearsLegacy ? null : current.legacyRaw,
			};
		});
	}

	function applyTemplate(id: StarterTemplateID) {
		const starter = AUTOMATION_TEMPLATES.find((item) => item.id === id);
		if (!starter) return;
		setDraftTemplateId(id);
		setName(t(`automations.template.${id}`));
		setPrompt(starter.prompt);
		setSchedule(scheduleFieldsFromRRule(starter.rrule));
		setValidationErrors({});
	}

	useEffect(() => {
		if (!open) return;
		if (!edited) void captureRendererEvent("ao.automations.create_opened");
		setCloudDraft(null);
		setProjectId(edited?.projectId ?? "");
		setName(edited?.displayName ?? "");
		setPrompt(edited?.prompt ?? "");
		setHarness(edited?.harness ?? "");
		setModel(automation?.model ?? cloudAutomation?.model ?? "");
		setMode(automation?.mode ?? "");
		// A cloud automation's "default" effort is the picker's unset one: the model's own.
		setEffort(automation?.effort ?? (cloudAutomation?.reasoningEffort === "default" ? "" : cloudAutomation?.reasoningEffort) ?? "");
		setContinueSession(cloudAutomation ? !(cloudAutomation.deleteSessionOnComplete ?? false) : automation?.continueSession ?? false);
		setModelValid(true);
		setCloudTuningTouched(false);
		setCalling(edited?.trigger === "call");
		setHookSecret("");
		setHookHeader(edited?.hookSignatureHeader ?? "");
		setHookFilters((edited?.hookFilters ?? []).join("\n"));
		setHookDedupeKey(edited?.hookDedupeKey ?? "");
		const defaultTime = nowLocalHHMM();
		const [defaultHour, defaultMinute] = defaultTime.split(":");
		const nextSchedule = edited
			? scheduleFieldsFromRRule(edited.rrule)
			: {
					preset: "daily" as const,
					time: defaultTime,
					customFrequency: "daily" as const,
					monthDay: "1",
					weekday: "MO" as WeekdayCode,
					hour: defaultHour,
					minute: defaultMinute,
					legacyRaw: null,
				};
		setInitialSchedule(nextSchedule);
		setSchedule(nextSchedule);
		setValidationErrors({});
		setDraftTemplateId("custom");
		if (!edited && initialTemplateId !== "custom") applyTemplate(initialTemplateId);
	// Language changes must not discard edits to an open form.
	// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, automation, cloudAutomation, initialTemplateId]);

	const nextRun = calling || schedule.legacyRaw || (edited && edited.timezone !== localTimezone())
		? null
		: nextScheduledRun(schedule);
	// Re-render when the shown run passes or the day turns, so Next run and its
	// Today/Tomorrow label stay true for as long as the dialog is open.
	const [clockTick, setClockTick] = useState(0);
	const nextRunAt = nextRun?.getTime();
	useEffect(() => {
		if (!open || nextRunAt === undefined) return;
		const now = Date.now();
		const midnight = new Date(now).setHours(24, 0, 0, 0);
		const timer = window.setTimeout(() => setClockTick((tick) => tick + 1), Math.min(nextRunAt, midnight) - now + 1000);
		return () => window.clearTimeout(timer);
	}, [open, nextRunAt, clockTick]);
	// This computer's daemon knows no Cloud project (it answers "Unknown
	// project"), so This computer offers the Scratchpad (Sessions) and local
	// projects. AO Cloud offers the organization's own cloud projects (not ones
	// shared in), a standalone project with no repository included; the
	// Scratchpad is this computer's, so it is no AO Cloud choice. A Cloud
	// standalone agent takes no session but its own: neither side offers it.
	const projectOptions = isCloud
		? workspaces
			.filter((item) => item.kind === CLOUD_PROJECT_KIND && item.cloudOrgId === cloudOrgId && !item.shared && !item.standaloneAgent)
			.map((item) => ({ value: item.id, label: item.name }))
		: [
			{ value: STANDALONE_WORKSPACE_ID, label: t("standalone.workspaceName") },
			...workspaces
				.filter((item) => item.kind !== CLOUD_PROJECT_KIND && item.kind !== STANDALONE_PROJECT_KIND && !item.standaloneAgent)
				.map((item) => ({ value: item.id, label: item.name })),
		];
	if (edited && !projectOptions.some((option) => option.value === edited.projectId)) {
		projectOptions.unshift({ value: edited.projectId, label: cloudAutomation ? cloudProjectName ?? t("automations.cloud.projectNotFound") : edited.projectId });
	}
	const cloudHarnessOptions = CLOUD_AUTOMATION_HARNESSES
		// Older control planes omit these lists; Agy needs explicit capability and login support.
		// The saved harness stays, so an edit before /me loads cannot rebind the automation to another agent.
		.filter((id) => cloudHarnesses?.includes(id) || id === cloudAutomation?.harness || (id !== "agy" && !cloudHarnesses?.length))
		// A run uses the login of the person it runs as, so offer only harnesses logged in to AO Cloud.
		.filter((id) => connectedCloudHarnesses?.includes(id) || id === cloudAutomation?.harness || (id !== "agy" && !connectedCloudHarnesses))
		.map((id) => ({ value: id, label: agentLabel(id) }));
	const cloudHarness = cloudHarnessOptions.find((option) => option.value === harness)?.value ?? cloudHarnessOptions[0]?.value;
	// Any saved change makes a cloud automation run as its editor (the contract's updateAutomation).
	const rebindsToEditor = Boolean(cloudAutomation && cloudUserId && cloudAutomation.runAs.userId !== cloudUserId);
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	// The ready agents, ranked as the composer offers them.
	const agentChoices = buildRankedAgentOptions({
		agents: harnesses,
		priorityRank: DEFAULT_AGENT_PRIORITY_RANK,
		agentOrder: settings?.agentOrder,
		fallbackAgents: [],
	}).filter(isReadyAgent).map(({ id, label }) => ({ id, label }));
	// Prefer an explicit choice, then the project's resolved worker, then the
	// first ready harness so Model isn't stuck on "Select agent" before a
	// project is picked.
	const selectedHarness = listedAgentId(harness || projectDefaultWorker, harnesses) || agentChoices[0]?.id || "";
	const queryClient = useQueryClient();
	// Another agent, alone or with one of its models, is taken at once, as on the new chat page.
	const switchAgent = (next: PendingAgentSwitch | undefined) => {
		if (!next) return;
		setHarness(next.harness);
		setModel(""); setMode(""); setEffort(""); setModelValid(true);
		setCloudTuningTouched(true);
		// The model and effort picked with the agent are its own: the reset on an agent change must keep them.
		if (previousHarness.current) previousHarness.current.harness = next.harness;
		if (next.model) {
			// Some agents list launch modes in place of models; AO Cloud's catalog lists only models.
			const catalog = isCloud ? undefined : queryClient.getQueryData(agentModelsQueryOptions(next.harness, daemonProjectId(projectId)).queryKey);
			if (catalog?.selectionMode === "mode") setMode(next.model);
			else setModel(next.model);
		}
		const nextEffort = switchEffort(next);
		if (nextEffort) setEffort(nextEffort);
	};
	const awaitingInheritedHarness = Boolean(automation && !automation.harness && !harness && !projectDefaults.loaded);
	// Match the daemon's base config plus overrides for a matching worker harness.
	const inheritedWorker = !projectDefaults.worker?.agent || listedAgentId(projectDefaults.worker.agent, harnesses) === selectedHarness ? projectDefaults.worker?.agentConfig : undefined;
	const inheritedModel = inheritedWorker?.model || projectDefaults.agentConfig?.model || "";
	const inheritedMode = inheritedWorker?.mode || projectDefaults.agentConfig?.mode || "";
	const inheritedEffort = inheritedWorker?.effort || projectDefaults.agentConfig?.effort || "";
	const displayedModel = model || (!mode ? inheritedModel : "");
	const displayedMode = mode || (!model ? inheritedMode : "");
	const displayedEffort = effort || (!model && !mode ? inheritedEffort : "");
	// AO Cloud validates a model at the harness boundary and runs the agent's
	// default in place of one it lacks, so a cloud form is held only by a model or
	// effort the person changed: never by an unreadable list or a saved pick.
	// An agent alone (no model or effort) runs its defaults, which need no readable list.
	const cloudTuningUnchanged = isCloud && (!cloudTuningTouched || (!model && !effort));
	const tuningBlocks = !modelValid && !cloudTuningUnchanged;
	// The agent the picker shows: AO Cloud's (one logged in to AO Cloud), or this computer's.
	const pickerHarness = isCloud ? cloudHarness ?? "" : selectedHarness;
	const previousHarness = useRef<{ automation?: Automation | CloudAutomation; harness: string } | null>(null);
	useEffect(() => {
		if (!open || awaitingInheritedHarness) { previousHarness.current = null; return; }
		if (!previousHarness.current || previousHarness.current.automation !== edited) {
			// Opening an edit hydrates its saved harness in the preceding effect.
			previousHarness.current = { automation: edited, harness: edited?.harness || pickerHarness };
			return;
		}
		const previous = previousHarness.current.harness;
		if ((isCloud ? previous : listedAgentId(previous, harnesses)) !== pickerHarness) {
			setModel(""); setMode(""); setEffort(""); setModelValid(true);
			previousHarness.current.harness = pickerHarness;
		}
	}, [open, edited, pickerHarness, awaitingInheritedHarness, isCloud, harnesses]);

	function clearValidationError(field: AutomationField) {
		setValidationErrors((current) => {
			if (!current[field]) return current;
			const next = { ...current };
			delete next[field];
			return next;
		});
	}

	async function submit(event: FormEvent) {
		event.preventDefault();
		if (tuningBlocks || (isCloud ? !cloudHarness : awaitingInheritedHarness)) return;
		const nextErrors: AutomationValidationErrors = {};
		if (!editing && !projectId) nextErrors.projectId = t("automations.validation.project");
		if (!name.trim()) nextErrors.name = t("automations.validation.name");
		if (!prompt.trim()) nextErrors.prompt = t("automations.validation.prompt");
		if (!calling && schedule.preset !== "custom") {
			if (!parseTimeValue(schedule.time)) nextErrors.time = t("automations.validation.time");
		} else if (!calling) {
			if (!parseHourMinute(schedule.hour, schedule.minute)) {
				nextErrors.hour = t("automations.validation.hour");
				nextErrors.minute = t("automations.validation.minute");
			}
			if (schedule.customFrequency === "monthly" && !/^[1-9]$|^[12]\d$|^3[01]$/.test(schedule.monthDay.trim())) {
				nextErrors.monthDay = t("automations.validation.date");
			}
		}
		setValidationErrors(nextErrors);
		const firstInvalid = (["projectId", "name", "prompt", "time", "hour", "minute", "monthDay"] as const).find((field) => nextErrors[field]);
		if (firstInvalid) {
			if (firstInvalid === "projectId") projectRef.current?.focus();
			else document.getElementById(AUTOMATION_FIELD_IDS[firstInvalid])?.focus();
			return;
		}
		const nextRRule = buildRRuleFromSchedule(schedule);
		const filterLines = hookFilters.split("\n").map((line) => line.trim()).filter(Boolean);
		const scheduleChanged = !(editing && initialSchedule && schedulesEqual(schedule, initialSchedule));
		const tuning = {
			...(!editing || model !== (automation?.model ?? "") ? { model } : {}),
			...(!editing || mode !== (automation?.mode ?? "") ? { mode } : {}),
			...(!editing || effort !== (automation?.effort ?? "") ? { effort } : {}),
		};
		const harnessChanged = !editing || harness !== (automation?.harness ?? "") || Object.keys(tuning).length > 0;
		const funnel = editing
			? null
			: {
					project_id: projectId,
					// Telemetry still files Weekdays under custom, where it lived before it was a preset.
					...(calling ? {} : { schedule_preset: schedule.preset === "weekdays" ? "custom" : schedule.preset }),
					prompt_length_bucket: automationPromptLengthBucket(prompt.trim()),
				};
		try {
			if (isCloud) {
				// A cloud automation runs in trusted mode, on the picked model and effort
				// (unset: the agent's own). An edit sends only what changed: any change
				// rebinds who it runs as.
				const cloudEffort = cloudAutomationEffort(effort);
				await onSubmit({
					runsOn: "cloud",
					...(editing ? {} : { projectId, timezone }),
					...(!cloudAutomation || name !== cloudAutomation.displayName ? { displayName: name } : {}),
					...(!cloudAutomation || prompt !== cloudAutomation.prompt ? { prompt } : {}),
					...(!cloudAutomation || cloudHarness !== cloudAutomation.harness ? { harness: cloudHarness } : {}),
					// A new one omits the agent's defaults; an edit sends a changed model ("" returns to the default).
					...((cloudAutomation ? cloudTuningTouched && model !== (cloudAutomation.model ?? "") : model) ? { model } : {}),
					...((cloudAutomation ? cloudTuningTouched && cloudEffort !== (cloudAutomation.reasoningEffort ?? "default") : cloudEffort !== "default") ? { reasoningEffort: cloudEffort } : {}),
					...(calling
						? {
								...(editing ? {} : { trigger: "call" as const, deleteSessionOnComplete: false }),
								...(hookHeader.trim() !== (cloudAutomation?.hookSignatureHeader ?? "") ? { hookSignatureHeader: hookHeader.trim() } : {}),
								...(filterLines.join("\n") !== (cloudAutomation?.hookFilters ?? []).join("\n") ? { hookFilters: filterLines } : {}),
								...(hookDedupeKey.trim() !== (cloudAutomation?.hookDedupeKey ?? "") ? { hookDedupeKey: hookDedupeKey.trim() } : {}),
								...(hookSecret || (!hookHeader.trim() && cloudAutomation?.hookSecretSet) ? { hookSecret } : {}),
							}
						: {
								...(scheduleChanged ? { rrule: nextRRule } : {}),
								// Compared with the default it opened with, so an unchanged save never rebinds.
								...(!cloudAutomation || continueSession === (cloudAutomation.deleteSessionOnComplete ?? false) ? { deleteSessionOnComplete: !continueSession } : {}),
							}),
				});
			} else await onSubmit({
				runsOn: "local",
				// Kind is not a form choice: automations are workers, and editing
				// leaves the stored kind untouched.
				...(editing ? {} : { projectId, ...(calling ? { trigger: "call" as const } : { timezone }), templateId, useCase: template?.useCase ?? "unknown", kind: "worker" as const }),
				displayName: name,
				prompt,
				...tuning,
				// A new pin resets omitted backend fields, so persist the complete tuple.
				...(harnessChanged && selectedHarness ? { harness: selectedHarness, model, mode, effort } : {}),
				...(continueSession !== (automation?.continueSession ?? false) ? { continueSession } : {}),
				...(calling
					? {
							hookSignatureHeader: hookHeader.trim(),
							hookFilters: filterLines,
							hookDedupeKey: hookDedupeKey.trim(),
							...(hookSecret || !hookHeader.trim() ? { hookSecret } : {}),
						}
					: scheduleChanged ? { rrule: nextRRule } : {}),
			});
		} catch (error) {
			if (!funnel) throw error;
			// The dialog already renders the mutation's error, so letting this
			// reject only reported the same failure a second time as an
			// unhandled renderer exception.
			void captureRendererEvent("ao.renderer.automation_create_failed", funnel);
			return;
		}
		if (funnel) void captureRendererEvent("ao.renderer.automation_create_succeeded", funnel);
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent showCloseButton={false} className={cn(centeredOnboardingDialogClass, "h-[min(640px,calc(100svh-24px))] max-h-none w-[min(960px,calc(100vw-24px))]")}>
				<div className="flex shrink-0 items-center gap-2 border-b border-border py-2 ps-4 pe-2">
					<DialogTitle className="min-w-0 flex-1 truncate text-heading-sm font-normal text-muted-foreground">
						{t(editing ? "automations.edit" : "automations.new")}
					</DialogTitle>
					<DialogDescription className="sr-only">
						{t(editing ? "automations.edit.description" : "automations.create.description")}
					</DialogDescription>
				</div>
				<form className="flex min-h-0 flex-1 flex-col" noValidate onSubmit={(event) => void submit(event)}>
					<div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-[minmax(0,1fr)_380px] md:overflow-hidden">
					<div className="flex min-h-0 flex-col gap-4 p-6 md:overflow-y-auto">
						{Object.keys(validationErrors).length > 0 ? (
							<div role="alert" className={cn(onboardingAlertErrorClass, "flex items-start gap-2")}>
								<TriangleAlert className="mt-0.5 size-icon-md shrink-0" aria-hidden="true" />
								<span>{t("automations.validation.summary")}</span>
							</div>
						) : null}
						<div className="flex flex-col gap-1">
							{/* The name reads as the dialog's heading; the pencil puts the caret in it. */}
							<div className="flex min-w-0 items-center gap-1">
								<input ref={nameRef} id={AUTOMATION_FIELD_IDS.name} required maxLength={120} value={name} placeholder={t("automations.field.name")} aria-label={t("automations.field.name")} aria-invalid={Boolean(validationErrors.name) || undefined} aria-describedby={validationErrors.name ? `${AUTOMATION_FIELD_IDS.name}-error` : undefined} onChange={(event) => { setName(event.target.value); if (event.target.value.trim()) clearValidationError("name"); }}
									className="field-sizing-content -ms-1.5 min-w-[4ch] max-w-full rounded-md bg-transparent px-1.5 py-0.5 text-heading font-semibold leading-tight text-foreground outline-none placeholder:text-passive focus:bg-input/50" />
								<Button type="button" size="icon-sm" variant="quiet" tabIndex={-1} aria-label={t("shell.rename")} onClick={() => { nameRef.current?.focus(); nameRef.current?.select(); }}>
									<Pencil aria-hidden="true" className="size-icon-sm" />
								</Button>
							</div>
							{validationErrors.name ? <p id={`${AUTOMATION_FIELD_IDS.name}-error`} className={onboardingFieldErrorClass}>{validationErrors.name}</p> : null}
						</div>
						<div className="flex min-h-48 flex-1 flex-col gap-2 rounded-lg border border-border bg-input/50 px-4 py-3 focus-within:border-ring has-aria-invalid:border-destructive">
							<label htmlFor={AUTOMATION_FIELD_IDS.prompt} className={FORM_CAPTION_CLASS}>{t("automations.field.prompt")}</label>
							<textarea
								id={AUTOMATION_FIELD_IDS.prompt}
								required
								value={prompt}
								aria-invalid={Boolean(validationErrors.prompt) || undefined}
								aria-describedby={validationErrors.prompt ? `${AUTOMATION_FIELD_IDS.prompt}-error` : undefined}
								onChange={(event) => { setPrompt(event.target.value); if (event.target.value.trim()) clearValidationError("prompt"); }}
								className="min-h-0 w-full flex-1 resize-none bg-transparent text-control leading-5 outline-none"
							/>
						</div>
						{validationErrors.prompt ? <p id={`${AUTOMATION_FIELD_IDS.prompt}-error`} className={onboardingFieldErrorClass}>{validationErrors.prompt}</p> : null}
					</div>
					<div className="flex min-h-0 flex-col gap-6 border-t border-border p-4 md:overflow-y-auto md:border-t-0 md:border-s">
						<section className="flex flex-col gap-2" aria-labelledby="automation-run-in">
						<h3 id="automation-run-in" className={FORM_CAPTION_CLASS}>{t("automations.section.runIn")}</h3>
						{cloudOrgId && !editing ? (
							<Field label={t("automations.field.runsOn")} hideLabel>
								<AutomationSelect
									icon={isCloud ? Cloud : Laptop}
									label={t("automations.field.runsOn")}
									value={isCloud ? "cloud" : "local"}
									onValueChange={(value) => { setCloudDraft(value === "cloud" ? { accountId: cloudAccountId, orgId: cloudOrgId } : null); setHookSecret(""); setCalling(false); setProjectId(""); setHarness(""); setModel(""); setMode(""); setEffort(""); setModelValid(true); clearValidationError("projectId"); }}
									options={[
										{ value: "local", label: t("automations.runsOn.local") },
										{ value: "cloud", label: t("automations.runsOn.cloud") },
									]}
								/>
								{isCloud ? <p className={onboardingFieldHintClass}>{t("automations.runsOn.cloudHint")}</p> : null}
							</Field>
						) : null}
						{/* The composer's project picker, then its one agent, model and effort picker: AO Cloud's lists its own models for the agents logged in to it. */}
						<div className="-ms-3 flex min-w-0 items-center gap-1">
							<SettingsOptionMenu
								triggerRef={projectRef}
								aria-invalid={Boolean(validationErrors.projectId)}
								aria-describedby={validationErrors.projectId ? `${AUTOMATION_FIELD_IDS.projectId}-error` : undefined}
								aria-label={`${t("automations.field.project")}: ${projectOptions.find((option) => option.value === projectId)?.label ?? t("automations.projectPlaceholder")}`}
								value={projectId}
								options={projectOptions}
								placeholder={t("automations.projectPlaceholder")}
								disabled={editing}
								onChange={(value) => { setProjectId(value); setModel(""); setMode(""); setEffort(""); setModelValid(true); clearValidationError("projectId"); }}
								menuAlign="start"
								menuClassName="w-48 max-h-72"
								menuItemClassName="gap-2! [&_svg]:text-current!"
								triggerVariant="ghost"
								triggerClassName={cn(TRIGGER_CLASS, "w-fit min-w-0")}
								showCaret={false}
								renderTrigger={(selected, placeholder) => (
									<span className="inline-flex min-w-0 items-center gap-1.5">
										<ProjectMark projectId={selected?.value} cloud={isCloud} className="size-icon-sm text-muted-foreground" />
										<span className="min-w-0 truncate">{selected?.label ?? placeholder}</span>
									</span>
								)}
								renderMenuItem={(option) => (
									<>
										<ProjectMark projectId={option.value} cloud={isCloud} className="size-icon-sm" />
										<span className="min-w-0 truncate">{option.label}</span>
									</>
								)}
							/>
							{isCloud && cloudHarness && open ? (
								<div className="flex shrink-0 items-center" inert={busy}>
									<AgentModelField
										key={cloudHarness + ":" + projectId}
										role="worker"
										variant="task"
										agentId={cloudHarness}
										projectId={projectId}
										cloudOrgId={cloudOrgId}
										model={model}
										mode=""
										effort={effort}
										onModelChange={(value) => { setModel(value); setCloudTuningTouched(true); }}
										onModeChange={() => {}}
										onEffortChange={(value) => { setEffort(value); setCloudTuningTouched(true); }}
										onEffortReset={setEffort}
										onValidityChange={setModelValid}
										agentSwitch={{ projectId, cloudOrgId, harnessView: "cloud", agents: cloudHarnessOptions.map((option) => ({ id: option.value, label: option.label })), disabled: busy, onPendingChange: switchAgent }}
									/>
								</div>
							) : isCloud ? (
								<SettingsOptionMenu
									aria-label={`${t("automations.agent")}: ${cloudHarnessOptions.find((option) => option.value === cloudHarness)?.label ?? t("automations.cloud.noConnectedAgent")}`}
									aria-describedby={cloudHarness ? undefined : "automation-agent-login"}
									value={cloudHarness ?? ""}
									options={cloudHarnessOptions}
									placeholder={t("automations.cloud.noConnectedAgent")}
									disabled={busy || !cloudHarness}
									onChange={setHarness}
									menuAlign="start"
									menuClassName="w-48 max-h-72"
									triggerVariant="ghost"
									triggerClassName={cn(TRIGGER_CLASS, "w-fit min-w-0")}
									showCaret={false}
								/>
							) : open ? (
								<div className="flex shrink-0 items-center" inert={busy || awaitingInheritedHarness} aria-busy={awaitingInheritedHarness}>
									<AgentModelField
										key={selectedHarness + ":" + projectId}
										role="worker"
										variant="task"
										agentId={selectedHarness}
										projectId={daemonProjectId(projectId)}
										model={displayedModel}
										mode={displayedMode}
										effort={displayedEffort}
										onModelChange={setModel}
										onModeChange={setMode}
										onEffortChange={setEffort}
										onValidityChange={setModelValid}
										agentSwitch={{ projectId: daemonProjectId(projectId), agents: agentChoices, disabled: busy, onPendingChange: switchAgent }}
									/>
								</div>
							) : null}
						</div>
						{validationErrors.projectId ? <p id={`${AUTOMATION_FIELD_IDS.projectId}-error`} className={onboardingFieldErrorClass}>{validationErrors.projectId}</p> : null}
						{isCloud && !cloudHarness ? (
							<div className="flex items-center justify-between gap-3">
								<p id="automation-agent-login" className={onboardingFieldHintClass}>{t("automations.cloud.connectAgentHint")}</p>
								<Button type="button" variant="secondary" size="sm" className="shrink-0" onClick={() => { onOpenChange(false); openGlobalSettings("harness", { harnessView: "cloud" }); }}>
									{t("createProject.openHarnessSettings")}
								</Button>
							</div>
						) : null}
						</section>
						<section className="flex flex-col gap-2" aria-labelledby="automation-schedule">
							<h3 id="automation-schedule" className={FORM_CAPTION_CLASS}>{t("automations.field.schedule")}</h3>
							<Field label={t("automations.field.schedule")} hideLabel>
								<AutomationSelect
									icon={Repeat}
									label={t("automations.field.schedule")}
									value={calling ? "call" : schedule.preset}
									onValueChange={(value) => {
										setCalling(value === "call");
										if (value !== "call") patchSchedule({ preset: value as ScheduleFields["preset"] });
										clearValidationError("time");
										clearValidationError("hour");
										clearValidationError("minute");
										clearValidationError("monthDay");
									}}
									options={editing && calling ? [{ value: "call", label: t("automations.whenCalled") }] : [
										{ value: "daily", label: t("automations.schedule.daily") },
										{ value: "weekdays", label: t("automations.customFrequency.weekdays") },
										{ value: "weekly", label: t("automations.schedule.weekly") },
										{ value: "custom", label: t("automations.schedule.custom") },
										...(editing || (isCloud && !cloudCalls) ? [] : [{ value: "call", label: t("automations.whenCalled") }]),
									]}
								/>
							</Field>
							{!calling && schedule.preset === "weekly" ? (
								<Field label={t("automations.field.weekday")} hideLabel>
									<AutomationSelect
										icon={CalendarClock}
										label={t("automations.field.weekday")}
										value={schedule.weekday}
										onValueChange={(value) => patchSchedule({ weekday: value as WeekdayCode })}
										options={WEEKDAY_CODES.map((code) => ({
											value: code,
											label: t(`automations.weekday.${code}`),
										}))}
									/>
								</Field>
							) : null}
							{!calling && schedule.preset !== "custom" ? (
								<Field label={t("automations.field.localTime")} id={AUTOMATION_FIELD_IDS.time} error={validationErrors.time} hideLabel>
									<div className="relative">
									<Clock aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 size-icon-sm -translate-y-1/2 text-muted-foreground" />
									<Input
										id={AUTOMATION_FIELD_IDS.time}
										type="text"
										inputMode="numeric"
										autoComplete="off"
										spellCheck={false}
										required
										placeholder="09:00"
										value={schedule.time}
										aria-invalid={Boolean(validationErrors.time) || undefined}
										aria-describedby={validationErrors.time ? `${AUTOMATION_FIELD_IDS.time}-error` : undefined}
										className="ps-9 tabular-nums"
										onChange={(event) => {
											const next = formatTimeDraft(event.target.value);
											patchSchedule({ time: next });
											if (parseTimeValue(next)) clearValidationError("time");
										}}
									/>
									</div>
								</Field>
							) : null}
						{calling ? (
							<>
								<Field label={t("automations.hook.address")}>
									{isCloud ? <HookUrl url={cloudAutomation?.hookUrl} /> : <HookAddress hookKey={automation?.hookKey} inForm />}
								</Field>
								<p className={onboardingFieldHintClass}>{t("automations.hook.promptHint", { example: "{{body.issue.title}}" })}</p>
								<div className="grid grid-cols-2 gap-3">
									<Field label={t("automations.hook.secret")} id="automation-hook-secret">
										<Input id="automation-hook-secret" type="password" autoComplete="off" value={hookSecret} placeholder={edited?.hookSecretSet ? t("automations.hook.secretKept") : undefined} onChange={(event) => setHookSecret(event.target.value)} />
									</Field>
									<Field label={t("automations.hook.signatureHeader")} id="automation-hook-header">
										<Input id="automation-hook-header" autoComplete="off" spellCheck={false} className="font-mono" placeholder="X-Hub-Signature-256" value={hookHeader} onChange={(event) => setHookHeader(event.target.value)} />
									</Field>
								</div>
								<Field label={t("automations.hook.filters")} id="automation-hook-filters">
									<textarea
										id="automation-hook-filters"
										spellCheck={false}
										placeholder="body.action=opened"
										value={hookFilters}
										onChange={(event) => setHookFilters(event.target.value)}
										data-field="textarea"
										className="min-h-16 w-full resize-y rounded-md border border-transparent bg-input/50 px-3 py-2 font-mono text-control leading-5 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
									/>
								</Field>
								<Field label={t("automations.hook.dedupeKey")} id="automation-hook-dedupe">
									<Input id="automation-hook-dedupe" autoComplete="off" spellCheck={false} className="font-mono" placeholder="{{headers.X-GitHub-Delivery}}" value={hookDedupeKey} onChange={(event) => setHookDedupeKey(event.target.value)} />
								</Field>
							</>
						) : schedule.preset === "custom" ? (
							<div className="grid grid-cols-2 gap-3">
								<div className="col-span-2"><Field label={t("automations.field.frequency")}>
									<AutomationSelect
										label={t("automations.field.frequency")}
										value={schedule.customFrequency}
										onValueChange={(value) => {
											patchSchedule({ customFrequency: value as ScheduleFields["customFrequency"] });
											clearValidationError("monthDay");
										}}
										options={[
											{ value: "daily", label: t("automations.customFrequency.daily") },
											{ value: "weekdays", label: t("automations.customFrequency.weekdays") },
											{ value: "weekly", label: t("automations.customFrequency.weekly") },
											{ value: "monthly", label: t("automations.customFrequency.monthly") },
										]}
									/>
								</Field></div>
								{schedule.customFrequency === "monthly" ? (
									<div className="col-span-2"><Field label={t("automations.field.date")} id={AUTOMATION_FIELD_IDS.monthDay} error={validationErrors.monthDay}>
										<Input
											id={AUTOMATION_FIELD_IDS.monthDay}
											inputMode="numeric"
											autoComplete="off"
											required
											value={schedule.monthDay}
											aria-invalid={Boolean(validationErrors.monthDay) || undefined}
											aria-describedby={validationErrors.monthDay ? `${AUTOMATION_FIELD_IDS.monthDay}-error` : undefined}
											className="tabular-nums"
											onChange={(event) => {
												const next = clampMonthDayDraft(event.target.value);
												patchSchedule({ monthDay: next });
												if (/^[1-9]$|^[12]\d$|^3[01]$/.test(next)) clearValidationError("monthDay");
											}}
										/>
									</Field></div>
								) : schedule.customFrequency === "weekly" ? (
									<div className="col-span-2"><Field label={t("automations.field.weekday")}>
										<AutomationSelect
											label={t("automations.field.weekday")}
											value={schedule.weekday}
											onValueChange={(value) => patchSchedule({ weekday: value as WeekdayCode })}
											options={WEEKDAY_CODES.map((code) => ({
												value: code,
												label: t(`automations.weekday.${code}`),
											}))}
										/>
									</Field></div>
								) : null}
								<Field label={t("automations.field.hour")} id={AUTOMATION_FIELD_IDS.hour} error={validationErrors.hour}>
									<Input
										id={AUTOMATION_FIELD_IDS.hour}
										inputMode="numeric"
										autoComplete="off"
										required
										placeholder="09"
										value={schedule.hour}
										aria-invalid={Boolean(validationErrors.hour) || undefined}
										className="tabular-nums"
										onChange={(event) => {
											const next = clampHourDraft(event.target.value);
											patchSchedule({ hour: next });
											if (parseHourMinute(next, schedule.minute)) {
												clearValidationError("hour");
												clearValidationError("minute");
											}
										}}
									/>
								</Field>
								<Field label={t("automations.field.minute")} id={AUTOMATION_FIELD_IDS.minute} error={validationErrors.minute}>
									<Input
										id={AUTOMATION_FIELD_IDS.minute}
										inputMode="numeric"
										autoComplete="off"
										required
										placeholder="00"
										value={schedule.minute}
										aria-invalid={Boolean(validationErrors.minute) || undefined}
										className="tabular-nums"
										onChange={(event) => {
											const next = clampMinuteDraft(event.target.value);
											patchSchedule({ minute: next });
											if (parseHourMinute(schedule.hour, next)) {
												clearValidationError("hour");
												clearValidationError("minute");
											}
										}}
									/>
								</Field>
							</div>
						) : null}
						{calling ? null : <p className={onboardingFieldHintClass}>{t("automations.timezone", { timezone })}</p>}
						</section>
						{isCloud && calling ? null : <section className="flex flex-col gap-2" aria-labelledby="automation-each-run">
							<h3 id="automation-each-run" className={FORM_CAPTION_CLASS}>{t("automations.field.eachRun")}</h3>
							<Field label={t("automations.field.eachRun")} hideLabel>
								<AutomationSelect
									icon={History}
									label={t("automations.field.eachRun")}
									value={continueSession ? "continue" : "fresh"}
									onValueChange={(value) => setContinueSession(value === "continue")}
									options={[
										{ value: "fresh", label: t("automations.eachRun.fresh") },
										{ value: "continue", label: t("automations.eachRun.continue") },
									]}
								/>
							</Field>
							<p className={onboardingFieldHintClass}>{t(continueSession ? "automations.eachRun.continueHint" : "automations.eachRun.freshHint")}</p>
						</section>}
						{rebindsToEditor && cloudHarness ? <p className={onboardingFieldHintClass}>{t("automations.cloud.rebindNotice", { agent: agentLabel(cloudHarness) })}</p> : null}
						{error ? <p role="alert" className={onboardingFieldErrorClass}>{error}</p> : null}
						{nextRun ? (
							<div className="mt-auto flex flex-col gap-1 rounded-lg border border-border px-4 py-3">
								<span className="text-xs text-muted-foreground">{t("automations.nextRun")}</span>
								<span className="text-sm text-foreground tabular-nums">{displayRelativeTime(nextRun, t, i18n.resolvedLanguage)}</span>
							</div>
						) : null}
					</div>
					</div>

					<div className={cn(onboardingFooterActionsEndClass, "shrink-0 flex-wrap border-t border-border px-4 py-3")}>
						<Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
							{t("automations.cancel")}
						</Button>
						<Button loading={busy} loadingLabel={t(editing ? "automations.saving" : "automations.creating")} type="submit" variant="primary" disabled={tuningBlocks || (isCloud ? !cloudHarness : awaitingInheritedHarness)}>
							{t(editing ? "automations.save" : "automations.create")}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function HookAddress({ hookKey, inForm = false }: { hookKey?: string; inForm?: boolean }) {
	const { t } = useTranslation();
	const status = useQuery({ queryKey: mobileStatusQueryKey, queryFn: fetchMobileStatus });
	if (!status.data) return null;
	const base = tunnelUrl(status.data);
	if (!base) {
		return (
			<span className="flex flex-wrap items-center gap-x-2 text-caption text-muted-foreground">
				{t("automations.hook.needsRemote")}
				{inForm ? null : <Button type="button" size="sm" variant="quiet" onClick={() => useUiStore.getState().openGlobalSettings("mobile", { preserveProject: true })}>{t("automations.hook.turnOnRemote")}</Button>}
			</span>
		);
	}
	return <HookUrl url={hookKey ? `${base}/hooks/${hookKey}` : undefined} />;
}

function HookUrl({ url }: { url?: string }) {
	const { t } = useTranslation();
	if (!url) return <span className="text-caption text-muted-foreground">{t("automations.hook.addressAfterCreate")}</span>;
	return (
		<span className="flex min-w-0 items-center gap-1">
			<code className="truncate font-mono text-caption text-foreground">{url}</code>
			<CopyButton compact text={url} label={t("automations.hook.copyAddress")} copiedLabel={t("automations.hook.copied")} />
		</span>
	);
}

/** A project's mark in the picker: the Scratchpad's note, as on the new chat page, a cloud for an AO Cloud project, or a folder. */
function ProjectMark({ projectId, cloud = false, className }: { projectId?: string; cloud?: boolean; className: string }) {
	const Icon = projectId === STANDALONE_WORKSPACE_ID ? StickyNote : cloud ? Cloud : Folder;
	return <Icon aria-hidden="true" className={cn("shrink-0", className)} />;
}

function AutomationSelect({
	label,
	value,
	onValueChange,
	options,
	icon: Icon,
}: {
	icon?: AppIcon;
	label: string;
	value: string;
	onValueChange: (value: string) => void;
	options: Array<{ value: string; label: string }>;
}) {
	return (
		<Select value={value} onValueChange={onValueChange}>
			<SelectTrigger size="sm" className="w-full text-control" aria-label={label}>
				<span className="flex min-w-0 items-center gap-2">
					{Icon ? <Icon aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" /> : null}
					<SelectValue />
				</span>
			</SelectTrigger>
			<SelectContent position="popper" side="bottom" align="start" sideOffset={4} className="max-h-64">
				{options.map((option) => (
					<SelectItem key={option.value} value={option.value}>
						{option.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

function Field({ label, id, error, hideLabel, children }: { label: string; id?: string; error?: string; hideLabel?: boolean; children: React.ReactNode }) {
	const labelClass = hideLabel ? "sr-only" : onboardingFormLabelClass;
	return (
		<div className="flex flex-col gap-2">
			{id ? <label htmlFor={id} className={labelClass}>{label}</label> : <span className={labelClass}>{label}</span>}
			{children}
			{error ? <p id={`${id}-error`} className={onboardingFieldErrorClass}>{error}</p> : null}
		</div>
	);
}

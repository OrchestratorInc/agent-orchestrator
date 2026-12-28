import { Gauge, RefreshCw } from "@/components/app-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import {
	agentAccountLabel,
	agentAccountsQueryKeyFor,
	agentAccountProviderHarness,
	agentAccountProviderNames,
	describeAccountProblem,
	fetchAgentAccounts,
	useAgentAccountActions,
	useAgentAccounts,
	type AgentAccount,
	type AgentAccountLimitWindow,
} from "../../hooks/useAgentAccounts";
import { useNow } from "../../hooks/useNow";
import { formatCountdown, formatPlanName, groupAccounts, usedPercent } from "../../lib/usage-limits";
import { formatRelativeTime } from "../../lib/usage-format";
import { cn } from "../../lib/utils";
import { AgentAvatar } from "../AgentAvatar";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { LimitWindowBar } from "./UsageLimits";

/** The sidebar's quick usage view: every subscription's windows at a glance, opening from the Usage button. */
export function QuickUsagePopover({
	trigger,
	onOpenUsage,
	tooltipSide = "top",
}: {
	trigger: ReactElement;
	onOpenUsage: () => void;
	/** Matches the trigger's layout: above in the V1 footer, below in the V2 footer, right in icon rails. */
	tooltipSide?: "top" | "right" | "bottom" | "left";
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const [tooltipOpen, setTooltipOpen] = useState(false);
	const suppressFocusRef = useRef(false);
	const suppressTimerRef = useRef<number | null>(null);
	const queryClient = useQueryClient();
	const warm = useCallback(() => {
		void queryClient.prefetchQuery({
			queryKey: agentAccountsQueryKeyFor(),
			queryFn: () => fetchAgentAccounts(false, undefined, true),
			staleTime: 30_000,
		});
	}, [queryClient]);
	useEffect(() => () => {
		if (suppressTimerRef.current !== null) window.clearTimeout(suppressTimerRef.current);
	}, []);
	// Radix restores focus to the trigger when the popover closes, and the tooltip
	// trigger opens on focus. Ignore that one focus event so the tooltip stays gone
	// after Open Usage or Escape; a later hover or Tab focus still opens it.
	const suppressRestoredFocus = useCallback(() => {
		suppressFocusRef.current = true;
		if (suppressTimerRef.current !== null) window.clearTimeout(suppressTimerRef.current);
		suppressTimerRef.current = window.setTimeout(() => {
			suppressFocusRef.current = false;
			suppressTimerRef.current = null;
		}, 100);
	}, []);
	const changeOpen = useCallback((next: boolean) => {
		setOpen(next);
		// The tooltip's hover state outlives the trigger's content when the popover
		// takes over on click, so dismiss it explicitly and keep it dismissed until
		// a fresh hover or focus after the popover closes.
		if (next) setTooltipOpen(false);
		if (!next) suppressRestoredFocus();
	}, [suppressRestoredFocus]);

	return (
		<Popover open={open} onOpenChange={changeOpen}>
			<PopoverAnchor asChild>
				<span
					className="inline-flex shrink-0"
					data-usage-tooltip-side={tooltipSide}
					onFocusCapture={(event) => {
						warm();
						if (suppressFocusRef.current) event.stopPropagation();
					}}
					onPointerDown={() => {
						warm();
						setTooltipOpen(false);
					}}
					onPointerEnter={warm}
				>
					<Tooltip
						open={tooltipOpen && !open}
						onOpenChange={(next) => setTooltipOpen(next && !open)}
					>
						<TooltipTrigger asChild>
							<PopoverTrigger asChild>{trigger}</PopoverTrigger>
						</TooltipTrigger>
						{open ? null : <TooltipContent side={tooltipSide}>{t("usage.title")}</TooltipContent>}
					</Tooltip>
				</span>
			</PopoverAnchor>
			<PopoverContent
				align="end"
				aria-label={t("usage.quick.title")}
				className="w-88 max-w-(--radix-popover-content-available-width) overflow-hidden"
				collisionPadding={8}
				side="right"
				sideOffset={8}
			>
				<QuickUsagePanel
					onOpenUsage={() => {
						setOpen(false);
						suppressRestoredFocus();
						onOpenUsage();
					}}
				/>
			</PopoverContent>
		</Popover>
	);
}

function QuickUsagePanel({ onOpenUsage }: { onOpenUsage: () => void }) {
	const { t } = useTranslation();
	const accounts = useAgentAccounts(true);
	const actions = useAgentAccountActions();
	const now = useNow(30_000);
	const [refreshing, setRefreshing] = useState(false);
	const [refreshError, setRefreshError] = useState<string | null>(null);
	const [refreshErrorAt, setRefreshErrorAt] = useState<number | null>(null);
	const providers = useMemo(() => groupAccounts(accounts.data ?? []), [accounts.data]);

	useEffect(() => {
		if (!refreshError || !accounts.data) return;
		const recovered = accounts.data.some((account) => {
			const fetchedAt = account.limits?.fetchedAt;
			return fetchedAt !== undefined && (refreshErrorAt === null || Date.parse(fetchedAt) > refreshErrorAt);
		});
		if (recovered) {
			setRefreshError(null);
			setRefreshErrorAt(null);
		}
	}, [accounts.data, accounts.dataUpdatedAt, refreshError, refreshErrorAt]);

	const refresh = async () => {
		const startedAt = Date.now();
		setRefreshing(true);
		setRefreshError(null);
		setRefreshErrorAt(null);
		try {
			await actions.refresh();
		} catch (error) {
			setRefreshError(error instanceof Error ? error.message : String(error));
			setRefreshErrorAt(startedAt);
		} finally {
			setRefreshing(false);
		}
	};

	return (
		<>
			<div className="flex min-h-9 shrink-0 items-center justify-between gap-2 pl-3.5 pr-1.5 pt-1">
				<div className="flex min-w-0 items-center gap-2">
					<Gauge className="size-icon-sm shrink-0 text-muted-foreground" aria-hidden="true" />
					<h2 className="truncate text-control font-medium text-foreground">{t("usage.title")}</h2>
				</div>
				<Button
					aria-label={t("usage.refresh")}
					disabled={refreshing}
					onClick={() => void refresh()}
					size="icon-xs"
					type="button"
					variant="quiet"
				>
					<RefreshCw className={cn("size-icon-sm", refreshing && "animate-spin")} aria-hidden="true" />
				</Button>
			</div>
			<div className="board-scrollbar max-h-96 overflow-y-auto overscroll-contain px-1.5 pb-1.5">
				{accounts.isLoading ? (
					<p className="px-2.5 py-6 text-center text-xs text-muted-foreground">{t("common.loading")}</p>
				) : accounts.error && providers.length === 0 ? (
					<p role="alert" className="px-2.5 py-6 text-center text-xs text-destructive">{accounts.error.message}</p>
				) : providers.length === 0 ? (
					<div className="flex flex-col items-center gap-1 px-4 py-6 text-center">
						<p className="text-control font-medium text-foreground">{t("usage.limits.empty")}</p>
						<p className="text-xs text-muted-foreground">{t("usage.limits.emptyBody")}</p>
					</div>
				) : (
					<div className="divide-y divide-border">
						{providers.map((entry) => (
							<section aria-label={agentAccountProviderNames[entry.provider]} className="flex flex-col gap-1 py-1.5" key={entry.provider}>
								{entry.accounts.map((account) => (
									<QuickAccountRow
										account={account}
										harness={agentAccountProviderHarness[entry.provider]}
										key={account.id}
										now={now}
										peers={entry.accounts}
									/>
								))}
							</section>
						))}
					</div>
				)}
			</div>
			{refreshError || (accounts.error && providers.length > 0 ? accounts.error.message : null) ? (
				<p className="px-3.5 pb-1.5 text-caption text-destructive" role="alert">{refreshError ?? accounts.error?.message}</p>
			) : null}
			<div className="border-t border-border p-1">
				<Button className="w-full" onClick={onOpenUsage} size="sm" type="button" variant="quiet">
					{t("usage.quick.open")}
				</Button>
			</div>
		</>
	);
}

function QuickAccountRow({ account, peers, harness, now }: {
	account: AgentAccount;
	peers: readonly AgentAccount[];
	harness: string;
	now: Date;
}) {
	const { t, i18n } = useTranslation();
	const windows = account.limits?.windows ?? [];
	const plan = formatPlanName(account.plan);
	const problem = describeAccountProblem(account, t);
	const issue = problem?.text ?? (account.signedIn ? null : account.loggedIn ? t("settings.agentAccounts.noSubscription") : t("usage.limits.signedOut"));
	const fetchedAt = account.limits?.fetchedAt;
	const staleFrom = issue && windows.length > 0 && fetchedAt ? t("usage.limits.staleFrom", { value: formatRelativeTime(fetchedAt, now, i18n.language) }) : null;

	return (
		<div className="flex flex-col gap-1.5 px-1.5 py-1.5" data-usage-account={account.id}>
			<div className="flex min-w-0 items-center gap-2">
				<AgentAvatar className="size-icon-md shrink-0" decorative provider={harness} />
				<span className="min-w-0 flex-1 truncate text-control font-medium text-foreground">{agentAccountLabel(account, peers, t)}</span>
				{plan ? <Badge variant="neutral">{plan}</Badge> : null}
			</div>
			{windows.length > 0 ? (
				// One grid for every window in this account so the label column and the
				// bar track are shared: a 100% bar is the same length in every row,
				// whatever the label length or language.
				// oxlint-disable-next-line shadcn/no-arbitrary-values -- the four limit columns (label up to 7.5rem, bar, percent, countdown) must stay aligned across every account row
				<div className="grid grid-cols-[fit-content(7.5rem)_minmax(0,1fr)_2.25rem_3.75rem] items-center gap-x-2.5 gap-y-1.5 ps-6">
					{windows.map((window) => <QuickWindowRow harness={harness} key={window.id} now={now} window={window} />)}
				</div>
			) : null}
			{issue ? (
				<p className="ps-6 text-caption text-muted-foreground">{staleFrom ? `${issue} · ${staleFrom}` : issue}</p>
			) : windows.length === 0 ? (
				<p className="ps-6 text-caption text-muted-foreground">{t("usage.limits.noWindows")}</p>
			) : null}
		</div>
	);
}

function QuickWindowRow({ window, harness, now }: { window: AgentAccountLimitWindow; harness: string; now: Date }) {
	const used = Math.round(usedPercent(window.usedPercent));
	const percent = `${used}%`;
	const countdown = formatCountdown(window.resetsAt, now);
	return (
		<>
			<span className="min-w-0 truncate text-caption text-muted-foreground" title={window.label}>{window.label}</span>
			<LimitWindowBar harness={harness} label={window.label} percent={percent} used={used} usedAtReset={null} />
			<span className={cn("text-end text-caption font-medium tabular-nums", used >= 100 ? "text-error" : used >= 75 ? "text-warning" : "text-foreground")}>
				{percent}
			</span>
			<span className="whitespace-nowrap text-end text-caption tabular-nums text-muted-foreground">{countdown ?? ""}</span>
		</>
	);
}

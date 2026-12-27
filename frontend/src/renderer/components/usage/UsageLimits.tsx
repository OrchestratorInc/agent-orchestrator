import { TriangleAlert } from "@/components/app-icons";
import { useId, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { agentAccountLabel, agentAccountProviderHarness, agentAccountProviderNames, describeAccountProblem, type AgentAccount, type AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { agentTone } from "../../lib/agent-tone";
import { formatCountdown, formatLimitWindow, formatResetTime, groupAccounts, limitTone, limitWindowPace, type LimitPace } from "../../lib/usage-limits";
import { formatRelativeTime } from "../../lib/usage-format";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { AgentAvatar } from "../AgentAvatar";
import { EmptyState } from "../EmptyState";
import { formatPlanName } from "../settings/AgentAccountsSection";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { Pressable } from "../ui/pressable";

export function UsageLimits({ accounts, now, refreshFailed, illustration = !refreshFailed }: { accounts: readonly AgentAccount[]; now: Date; refreshFailed?: boolean; illustration?: boolean }) {
	const { t } = useTranslation();
	const providers = useMemo(() => groupAccounts(accounts), [accounts]);
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);

	if (providers.length === 0) {
		return (
			<EmptyState
				className="flex-1 justify-center pb-empty-offset-y"
				scene={illustration ? "usage" : undefined}
				title={t("usage.limits.empty")}
				description={t("usage.limits.emptyBody")}
				actions={<Button variant="primary" size="sm" onClick={() => openGlobalSettings("harness")}>{t("usage.limits.openSettings")}</Button>}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-10">
			{providers.map((entry) => {
				const single = entry.accounts.length === 1 ? entry.accounts[0] : undefined;
				const checkedAt = single?.signedIn && !single.problemKind && !single.problem && !refreshFailed ? single.limits?.fetchedAt : undefined;
				return (
					<LimitProvider key={entry.provider} harness={agentAccountProviderHarness[entry.provider]} name={agentAccountProviderNames[entry.provider]} count={entry.accounts.length} now={now} checkedAt={checkedAt}>
						{entry.accounts.map((account) => (
							<AccountLimitRows key={account.id} account={account} peers={entry.accounts} now={now} refreshFailed={refreshFailed} showAge={!checkedAt} />
						))}
					</LimitProvider>
				);
			})}
			{providers.length === 0 && accounts.length > 0 ? <p className="text-xs text-muted-foreground">{t("usage.limits.emptyBody")}</p> : null}
		</div>
	);
}

export const LIMIT_GRID = "grid grid-cols-2 items-center gap-x-4 @lg:grid-cols-[minmax(7rem,auto)_minmax(5.5rem,max-content)_minmax(0,1fr)_auto]";

export function LimitProvider({ harness, name, count, cloud, children, now, checkedAt }: {
	harness: string;
	name: string;
	count: number;
	cloud?: boolean;
	children: ReactNode;
	now: Date;
	checkedAt?: string;
}) {
	const { t } = useTranslation();
	const headingId = useId();
	const Heading = cloud ? "h3" : "h2";
	return (
		<section aria-labelledby={headingId} className="@container flex flex-col gap-4">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<Heading id={headingId} className="inline-flex items-center gap-2 text-control font-medium text-foreground">
					<AgentAvatar provider={harness} decorative className="size-icon-md" />
					{name}
				</Heading>
				<span className="text-xs text-muted-foreground">{t("usage.limits.accounts", { count })}</span>
				<ReadingAge observedAt={checkedAt} now={now} className="ms-auto" />
			</div>
			<div className={cn(LIMIT_GRID, "gap-y-3")}>{children}</div>
		</section>
	);
}

function AccountLimitRows({ account, peers, now, refreshFailed, showAge }: { showAge: boolean; account: AgentAccount; peers: readonly AgentAccount[]; now: Date; refreshFailed?: boolean }) {
	const { t } = useTranslation();
	const windows = account.limits?.windows ?? [];
	const plan = formatPlanName(account.plan);
	const resetCredits = account.limits?.resetCredits ?? 0;
	const meta = [
		account.device ? t("usage.limits.thisComputer") : null,
		plan ? t("settings.codexAccounts.planLabel", { name: plan }) : null,
		account.default ? t("settings.agentAccounts.default") : null,
		resetCredits > 0 ? t("usage.limits.resetCredits", { value: resetCredits }) : null,
	].filter(Boolean).join(" · ");
	const problem = describeAccountProblem(account, t);
	const issue = problem?.text ?? (account.refreshing || account.signedIn ? null : account.loggedIn ? t("settings.agentAccounts.noSubscription") : t("usage.limits.signedOut"));
	// A check that failed on its own clears by itself, and an API-key login has no limits to fix.
	const needsUser = problem ? problem.actionable : Boolean(issue) && !account.loggedIn;
	return (
		<LimitAccount
			id={account.id}
			harness={agentAccountProviderHarness[account.provider]}
			windows={windows}
			name={agentAccountLabel(account, peers, t)}
			meta={meta}
			showAge={showAge}
			observedAt={account.limits?.fetchedAt}
			now={now}
			refreshing={account.refreshing}
			cached={Boolean(issue || refreshFailed)}
			issue={issue ? (
				<span className="inline-flex items-center gap-1 text-xs text-muted-foreground" data-account-problem={problem ? account.problemKind ?? "unavailable" : undefined}>
					{needsUser ? <TriangleAlert aria-hidden="true" className="size-icon-sm shrink-0 text-warning" /> : null}
					{issue}
					{problem?.detail ? <Tooltip><TooltipTrigger asChild><Pressable type="button" className="text-center underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:text-foreground">{t("settings.agentAccounts.problemDetails")}</Pressable></TooltipTrigger><TooltipContent className="max-w-sm break-words font-mono">{problem.detail}</TooltipContent></Tooltip> : null}
				</span>
			) : null}
		/>
	);
}

export function ReadingAge({ observedAt, now, cached, className }: { observedAt?: string; now: Date; cached?: boolean; className?: string }) {
	const { t, i18n } = useTranslation();
	if (!observedAt) return null;
	const stale = readingStale(observedAt, now);
	const age = formatRelativeTime(observedAt, now, i18n.language);
	const checked = age ? t(cached ? "usage.limits.staleFrom" : "usage.limits.checked", { value: age }) : null;
	return (
		<span className={cn("text-xs", stale ? "text-warning not-dark:text-caution" : "text-muted-foreground", className)}>
			{[checked, stale && t("usage.cloudLimits.stale")].filter(Boolean).join(" · ")}
		</span>
	);
}

function readingStale(observedAt: string, now: Date): boolean {
	const age = now.getTime() - Date.parse(observedAt);
	return !Number.isFinite(age) || age > 60 * 60_000;
}

export function LimitAccount({ id, name, meta, showAge, cloud, observedAt, now, refreshing, cached, issue, harness, windows }: {
	harness: string;
	windows: readonly AgentAccountLimitWindow[];
	id: string;
	name: string;
	meta: string;
	showAge: boolean;
	cloud?: boolean;
	observedAt?: string;
	now: Date;
	refreshing?: boolean;
	cached: boolean;
	issue: ReactNode;
}) {
	const { t } = useTranslation();
	const headingId = useId();
	const Heading = cloud ? "h4" : "h3";
	const paceAt = issue || refreshing || cached ? undefined : observedAt;
	return (
		<div role="group" aria-labelledby={headingId} data-usage-account={cloud ? undefined : id} data-usage-cloud-account={cloud ? id : undefined} className="col-span-full grid min-w-0 grid-cols-subgrid items-center gap-y-3 not-first:mt-4">
			<div className="col-span-full flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
				<Heading id={headingId} className="truncate text-control font-medium text-foreground" title={name}>{name}</Heading>
				{meta ? <span className="text-xs text-muted-foreground">{meta}</span> : null}
				{showAge ? <ReadingAge observedAt={observedAt} now={now} cached={cached && windows.length > 0} /> : null}
				{refreshing ? <span role="status" className="text-xs text-muted-foreground">{t("settings.codexAccounts.capacityChecking")}</span> : null}
				{issue}
			</div>
			{windows.map((window) => <LimitWindowRow key={window.id} window={window} cloud={cloud} harness={harness} accountHeading={headingId} observedAt={paceAt} now={now} />)}
			{!windows.length && !issue && !refreshing ? (
				<p className="col-span-full text-xs text-muted-foreground">{cloud && !observedAt ? t("usage.cloudLimits.noReading") : t("usage.limits.noWindows")}</p>
			) : null}
		</div>
	);
}

export function LimitWindowBar({ label, percent, used, usedAtReset, harness, describedBy }: {
	describedBy?: string;
	label: string;
	percent: string;
	used: number;
	usedAtReset: number | null;
	harness: string;
}) {
	const { t } = useTranslation();
	const tone = limitTone(used)?.fill;
	return (
		<div
			role="progressbar"
			aria-label={t("usage.limits.barLabel", { window: label, value: percent })}
			aria-describedby={describedBy}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={used}
			className="relative h-2.5 min-w-0 overflow-hidden rounded-full bg-muted"
		>
			<div className={cn("h-full rounded-full", tone)} style={{ width: `${used}%`, backgroundColor: tone ? undefined : agentTone(harness) }} />
			{usedAtReset !== null && usedAtReset > used ? (
				// Clamped by the marker's own width so a projection that hits 100% stays inside the clipped track.
				<div aria-hidden="true" className="absolute inset-y-0 w-0.5 bg-foreground/70" style={{ insetInlineStart: `min(${usedAtReset}%, calc(100% - 0.125rem))` }} />
			) : null}
		</div>
	);
}

function LimitWindowPace({ pace, now }: { pace: LimitPace; now: Date }) {
	const { t, i18n } = useTranslation();
	const runsOutIn = pace.runsOutAt ? formatCountdown(pace.runsOutAt.toISOString(), now, i18n.language) : null;
	return (
		<p className={cn("col-span-2 -mt-2 inline-flex items-center gap-1.5 text-xs tabular-nums @lg:col-start-3", pace.runsOutAt ? "text-warning not-dark:text-caution" : "text-muted-foreground")}>
			{pace.runsOutAt ? <TriangleAlert aria-hidden="true" className="size-icon-sm" /> : null}
			{pace.runsOutAt
				? runsOutIn ? t("usage.limits.paceRunsOut", { value: runsOutIn }) : t("usage.limits.paceRanOut")
				: t("usage.limits.paceUsed", { value: new Intl.NumberFormat(i18n.language, { style: "percent", maximumFractionDigits: 0 }).format(pace.atReset / 100) })}
		</p>
	);
}

export function LimitWindowRow({ window, observedAt, harness, now, accountHeading, cloud }: { window: AgentAccountLimitWindow; cloud?: boolean; accountHeading?: string; observedAt?: string; harness: string; now: Date }) {
	const { t, i18n } = useTranslation();
	const remainingId = useId();
	const resetId = useId();
	const reading = formatLimitWindow(window, now, i18n.language);
	if (reading.used === null) {
		return (
			<div className="col-span-full flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<span className="text-control text-foreground wrap-anywhere">{window.label}</span>
				<span className="text-xs text-muted-foreground">{t(reading.status)}</span>
			</div>
		);
	}
	const { used, usedLabel, remainingLabel, resetAt } = reading;
	const pace = observedAt && !readingStale(observedAt, now) ? limitWindowPace(window, observedAt) : null;
	const usedAtReset = pace?.atReset ?? null;
	const resets = cloud ? formatResetTime(window.resetsAt, now, i18n.language) : formatCountdown(window.resetsAt, now, i18n.language);
	const remaining = t("usage.limits.remaining", { value: remainingLabel });
	return (
		<>
			<span className="truncate text-control text-foreground" title={window.label}>{window.label}</span>
			<span aria-hidden="true" className="text-end" title={remaining}>
				<span className="text-heading-sm tabular-nums text-foreground">{usedLabel}</span>
				<span className="ms-1 text-xs text-muted-foreground">{t("usage.limits.used")}</span>
			</span>
			<span id={remainingId} hidden>{remaining}</span>
			<LimitWindowBar label={window.label} percent={usedLabel} used={used} usedAtReset={usedAtReset} harness={harness} describedBy={[remainingId, resetId, accountHeading].filter(Boolean).join(" ")} />
			<span id={resetId} className="text-end text-xs tabular-nums text-muted-foreground">
				{resets && resetAt !== null ? (
					<time dateTime={window.resetsAt ?? undefined} title={new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }).format(resetAt)}>
						{t(cloud ? "usage.cloudLimits.resets" : "usage.limits.resetsIn", { value: resets })}
					</time>
				) : t("usage.limits.unknownReset")}
			</span>
			{pace ? <LimitWindowPace pace={pace} now={now} /> : null}
		</>
	);
}

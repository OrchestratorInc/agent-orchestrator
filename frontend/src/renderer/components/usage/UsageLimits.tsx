import { TriangleAlert } from "@/components/app-icons";
import { useId, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { agentAccountLabel, agentAccountProviderHarness, agentAccountProviderNames, describeAccountProblem, type AgentAccount, type AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { agentTone } from "../../lib/agent-tone";
import { formatCountdown, groupAccounts, limitWindowPace, usedPercent, type LimitPace } from "../../lib/usage-limits";
import { formatRelativeTime } from "../../lib/usage-format";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { AgentAvatar } from "../AgentAvatar";
import { EmptyState } from "../EmptyState";
import { formatPlanName } from "../settings/AgentAccountsSection";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { Pressable } from "../ui/pressable";

export function usedTone(used: number): string | null {
	return used >= 100 ? "bg-error" : used >= 75 ? "bg-warning" : null;
}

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
		<div className="flex flex-col gap-8">
			{providers.map((entry) => (
				<LimitProvider key={entry.provider} harness={agentAccountProviderHarness[entry.provider]} name={agentAccountProviderNames[entry.provider]} count={entry.accounts.length}>
					{entry.accounts.map((account) => (
						<AccountLimitRows key={account.id} account={account} peers={entry.accounts} now={now} refreshFailed={refreshFailed} />
					))}
				</LimitProvider>
			))}
			{providers.length === 0 && accounts.length > 0 ? <p className="text-xs text-muted-foreground">{t("usage.limits.emptyBody")}</p> : null}
		</div>
	);
}

export function LimitProvider({ harness, name, count, cloud, children }: { harness: string; name: string; count: number; cloud?: boolean; children: ReactNode }) {
	const { t } = useTranslation();
	const headingId = useId();
	const Heading = cloud ? "h3" : "h2";
	return (
		<section aria-labelledby={headingId} className="flex flex-col gap-5">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border pb-2">
				<Heading id={headingId} className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
					<AgentAvatar provider={harness} decorative className="size-icon-md" />
					{name}
				</Heading>
				<span className="text-xs text-muted-foreground">{t("usage.limits.accounts", { count })}</span>
			</div>
			{children}
		</section>
	);
}

function AccountLimitRows({ account, peers, now, refreshFailed }: { account: AgentAccount; peers: readonly AgentAccount[]; now: Date; refreshFailed?: boolean }) {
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

export function LimitAccount({ id, name, meta, cloud, observedAt, now, refreshing, cached, issue, harness, windows }: {
	harness: string;
	windows: readonly AgentAccountLimitWindow[];
	id: string;
	name: string;
	meta: string;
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
		<div role="group" aria-labelledby={headingId} data-usage-account={cloud ? undefined : id} data-usage-cloud-account={cloud ? id : undefined} className="@container flex min-w-0 flex-col gap-3">
			<div className="flex flex-col items-start gap-1">
				<div className="flex w-full flex-wrap items-baseline gap-x-2 gap-y-1">
					<Heading id={headingId} className="min-w-0 text-control font-medium text-foreground wrap-anywhere">{name}</Heading>
					{meta ? <span className="text-xs text-muted-foreground">{meta}</span> : null}
					<ReadingAge observedAt={observedAt} now={now} cached={cached && windows.length > 0} className="ms-auto" />
				</div>
				{refreshing ? <span role="status" className="text-xs text-muted-foreground">{t("settings.codexAccounts.capacityChecking")}</span> : null}
				{issue}
			</div>
			{windows.map((window) => <LimitWindowRow key={window.id} window={window} harness={harness} accountHeading={headingId} observedAt={paceAt} now={now} />)}
			{!windows.length && !issue && !refreshing ? (
				<p className="text-xs text-muted-foreground">{cloud && !observedAt ? t("usage.cloudLimits.noReading") : t("usage.limits.noWindows")}</p>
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
	const tone = usedTone(used);
	return (
		<div
			role="progressbar"
			aria-label={t("usage.limits.barLabel", { window: label, value: percent })}
			aria-describedby={describedBy}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={used}
			className="relative col-span-full row-start-3 h-2 min-w-0 overflow-hidden rounded-full bg-muted @md:row-start-2 @2xl:col-span-6 @2xl:row-start-auto"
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
		<p className={cn("inline-flex items-center gap-1.5 text-xs tabular-nums", pace.runsOutAt ? "text-warning not-dark:text-caution" : "text-muted-foreground")}>
			{pace.runsOutAt ? <TriangleAlert aria-hidden="true" className="size-icon-sm" /> : null}
			{pace.runsOutAt
				? runsOutIn ? t("usage.limits.paceRunsOut", { value: runsOutIn }) : t("usage.limits.paceRanOut")
				: t("usage.limits.paceUsed", { value: new Intl.NumberFormat(i18n.language, { style: "percent", maximumFractionDigits: 0 }).format(pace.atReset / 100) })}
		</p>
	);
}

export function LimitWindowRow({ window, observedAt, harness, now, accountHeading }: { window: AgentAccountLimitWindow; accountHeading?: string; observedAt?: string; harness: string; now: Date }) {
	const { t, i18n } = useTranslation();
	const remainingId = useId();
	const resetId = useId();
	const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
	if (reset <= now.getTime()) {
		return (
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<span className="text-control text-foreground wrap-anywhere">{window.label}</span>
				<span className="text-xs text-muted-foreground">{t("usage.cloudLimits.resetSince")}</span>
			</div>
		);
	}
	const used = usedPercent(window.usedPercent);
	const pace = observedAt && !readingStale(observedAt, now) ? limitWindowPace(window, observedAt) : null;
	const usedAtReset = pace?.atReset ?? null;
	const countdown = formatCountdown(window.resetsAt, now, i18n.language);
	const format = new Intl.NumberFormat(i18n.language, { style: "percent", maximumFractionDigits: 1 });
	const tenths = Math.round(used * 10);
	const partial = used > 0 && used < 100;
	const percent = (value: number) => {
		if (partial && value === 0) return `<${format.format(0.001)}`;
		if (partial && value === 1000) return `>${format.format(0.999)}`;
		return format.format(value / 1000);
	};
	const usedLabel = percent(tenths);
	return (
		<div className="grid grid-cols-2 items-center gap-x-3 gap-y-1 tabular-nums @md:grid-cols-12">
			<span className="col-span-full text-control text-foreground wrap-anywhere @md:col-span-5 @2xl:col-span-2">{window.label}</span>
			<span aria-hidden="true" className="text-control text-muted-foreground @md:col-span-3 @md:text-end @2xl:col-span-2">
				{t("settings.codexAccounts.percentUsed", { value: usedLabel })}
			</span>
			<LimitWindowBar label={window.label} percent={usedLabel} used={used} usedAtReset={usedAtReset} harness={harness} describedBy={[remainingId, resetId, accountHeading].filter(Boolean).join(" ")} />
			<span id={remainingId} className="text-end text-sm font-medium text-foreground @md:col-span-4 @2xl:col-span-2">
				{t("usage.limits.remaining", { value: percent(1000 - tenths) })}
			</span>
			<div className="col-span-full flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
				<span id={resetId}>
					{countdown ? (
						<time dateTime={window.resetsAt ?? undefined}>
							{t("usage.limits.resetsIn", { value: countdown })} · {new Intl.DateTimeFormat(i18n.language, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(reset)}
						</time>
					) : t("usage.limits.unknownReset")}
				</span>
				{pace ? <LimitWindowPace pace={pace} now={now} /> : null}
			</div>
		</div>
	);
}

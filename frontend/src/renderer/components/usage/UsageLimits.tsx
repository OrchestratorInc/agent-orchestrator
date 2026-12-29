import { TriangleAlert } from "lucide-react";
import { useMemo } from "react";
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
import { LocalCursorLimits } from "./CursorLimits";

export function usedTone(used: number): string | null {
	return used >= 100 ? "bg-error" : used >= 75 ? "bg-warning" : null;
}

export function UsageLimits({ accounts, cursorSignedIn = false, now, illustration = true }: { accounts: readonly AgentAccount[]; cursorSignedIn?: boolean; now: Date; illustration?: boolean }) {
	const { t, i18n } = useTranslation();
	const providers = useMemo(() => groupAccounts(accounts), [accounts]);
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);

	if (providers.length === 0 && !cursorSignedIn) {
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
			{providers.map((entry) => (
				<section key={entry.provider} aria-labelledby={`usage-limits-${entry.provider}`} className="flex flex-col gap-4">
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
						<h2 id={`usage-limits-${entry.provider}`} className="inline-flex items-center gap-2 text-control font-medium text-foreground">
							<AgentAvatar provider={agentAccountProviderHarness[entry.provider]} decorative className="size-4" />
							{agentAccountProviderNames[entry.provider]}
						</h2>
						<span className="text-xs text-muted-foreground">{t("usage.limits.accounts", { count: entry.accounts.length })}</span>
						{entry.checkedAt ? (
							<span className="ms-auto text-xs text-muted-foreground">{t("usage.limits.checked", { value: formatRelativeTime(entry.checkedAt, now, i18n.language) })}</span>
						) : null}
					</div>
					<div className="grid grid-cols-[minmax(7rem,auto)_5.5rem_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-3">
						{entry.accounts.map((account, index) => (
							<AccountLimitRows key={account.id} account={account} peers={entry.accounts} harness={agentAccountProviderHarness[entry.provider]} first={index === 0} now={now} />
						))}
					</div>
				</section>
			))}
			{cursorSignedIn ? <LocalCursorLimits /> : null}
			{providers.length === 0 && accounts.length > 0 ? <p className="text-xs text-muted-foreground">{t("usage.limits.emptyBody")}</p> : null}
		</div>
	);
}

function AccountLimitRows({ account, peers, harness, first, now }: { account: AgentAccount; peers: readonly AgentAccount[]; harness: string; first: boolean; now: Date }) {
	const { t, i18n } = useTranslation();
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
	const issue = problem?.text ?? (account.signedIn ? null : account.loggedIn ? t("settings.agentAccounts.noSubscription") : t("usage.limits.signedOut"));
	// A check that failed on its own clears by itself, and an API-key login has no limits to fix.
	const needsUser = problem ? problem.actionable : Boolean(issue) && !account.loggedIn;
	const fetchedAt = account.limits?.fetchedAt;
	const staleFrom = issue && windows.length > 0 && fetchedAt ? t("usage.limits.staleFrom", { value: formatRelativeTime(fetchedAt, now, i18n.language) }) : null;
	return (
		<>
			<div className={cn("col-span-full flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5", !first && "mt-4")} data-usage-account={account.id}>
				<span className="truncate text-control font-medium text-foreground">{agentAccountLabel(account, peers, t)}</span>
				{meta ? <span className="text-xs text-muted-foreground">{meta}</span> : null}
				{issue ? (
					<span className="inline-flex items-center gap-1 text-xs text-muted-foreground" data-account-problem={problem ? account.problemKind ?? "unavailable" : undefined}>
						{needsUser ? <TriangleAlert aria-hidden="true" className="size-icon-sm self-center text-warning" /> : null}
						{staleFrom ? `${issue} · ${staleFrom}` : issue}
						{problem?.detail ? <Tooltip><TooltipTrigger asChild><Pressable type="button" className="text-center underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:text-foreground">{t("settings.agentAccounts.problemDetails")}</Pressable></TooltipTrigger><TooltipContent className="max-w-sm break-words font-mono">{problem.detail}</TooltipContent></Tooltip> : null}
					</span>
				) : null}
			</div>
			{windows.map((window) => <LimitWindowRow key={window.id} window={window} fetchedAt={account.limits?.fetchedAt} harness={harness} now={now} />)}
			{windows.length === 0 && !issue ? <p className="col-span-full text-xs text-muted-foreground">{t("usage.limits.noWindows")}</p> : null}
		</>
	);
}

export function LimitWindowBar({ label, percent, used, usedAtReset, harness }: {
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

export function LimitWindowPace({ pace, usedAtReset, now }: { pace: LimitPace; usedAtReset: number | null; now: Date }) {
	const { t, i18n } = useTranslation();
	const runsOutIn = pace.runsOutAt ? formatCountdown(pace.runsOutAt.toISOString(), now) : null;
	return (
		<p className={cn("col-span-2 col-start-3 -mt-2 inline-flex items-center gap-1.5 text-xs tabular-nums", pace.runsOutAt ? "text-warning" : "text-muted-foreground")}>
			{pace.runsOutAt ? <TriangleAlert aria-hidden="true" className="size-icon-sm" /> : null}
			{pace.runsOutAt
				? runsOutIn ? t("usage.limits.paceRunsOut", { value: runsOutIn }) : t("usage.limits.paceRanOut")
				: t("usage.limits.paceUsed", { value: new Intl.NumberFormat(i18n.language, { style: "percent", maximumFractionDigits: 0 }).format((usedAtReset ?? 0) / 100) })}
		</p>
	);
}

export function quotaLabels(used: number, locale: string) {
	const format = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 4 }).format;
	return { percent: format(used / 100), remaining: format((100 - used) / 100) };
}

export function LimitWindowRow({ window, fetchedAt, harness, now }: { window: AgentAccountLimitWindow; fetchedAt?: string; harness: string; now: Date }) {
	const { t, i18n } = useTranslation();
	const countdown = formatCountdown(window.resetsAt, now);
	if (!Number.isFinite(window.usedPercent) || (window.resetsAt != null && !countdown)) {
		return <>
			<span className="truncate text-control text-foreground">{window.label}</span>
			<span className="col-span-3 text-xs text-muted-foreground">{t("usage.engines.unavailable")}</span>
		</>;
	}
	const used = usedPercent(window.usedPercent);

	const pace = fetchedAt ? limitWindowPace(window, fetchedAt) : null;
	const usedAtReset = pace ? Math.min(100, pace.atReset) : null;

	const { percent, remaining } = quotaLabels(["unreal-agent","muse","copilot","cursor","gemini"].includes(harness) ? Math.round(used) : used, i18n.language);
	return (
		<>
			<span className="truncate text-control text-foreground">{window.label}</span>
			<span className="text-end">
				<span className="text-heading-sm tabular-nums text-foreground">{percent}</span>
				<span className="ms-1 text-xs text-muted-foreground">{t("usage.limits.used")}</span>
			</span>
			<LimitWindowBar label={window.label} percent={percent} used={used} usedAtReset={usedAtReset} harness={harness} />
			<span className="whitespace-nowrap text-end text-xs tabular-nums text-muted-foreground">
				<span className="block">{t("usage.engines.remaining", { value: remaining })}</span>
				{countdown ? <span>{t("usage.limits.resetsIn", { value: countdown })}</span> : null}
			</span>
			{pace ? <LimitWindowPace pace={pace} usedAtReset={usedAtReset} now={now} /> : null}
		</>
	);
}

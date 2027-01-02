import { TriangleAlert } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { agentAccountLabel, agentAccountProviderHarness, agentAccountProviderNames, describeAccountProblem, type AgentAccount, type AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { agentTone } from "../../lib/agent-tone";
import { formatCountdown, groupAccounts, limitWindowPace, limitWindowState, staleReading, usedPercent, type LimitPace } from "../../lib/usage-limits";
import { observationLabel, type LimitObservation } from "../../lib/limit-observation";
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

export function UsageLimits({ accounts, now, illustration = true }: { accounts: readonly AgentAccount[]; now: Date; illustration?: boolean }) {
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
			{providers.map((entry) => (
				<LimitProviderSection key={entry.provider} id={`usage-limits-${entry.provider}`} heading="h2" agent={agentAccountProviderHarness[entry.provider]} name={agentAccountProviderNames[entry.provider]} count={entry.accounts.length} checkedAt={entry.checkedAt} now={now}>
					{entry.accounts.map((account, index) => (
						<AccountLimitRows key={account.id} account={account} peers={entry.accounts} harness={agentAccountProviderHarness[entry.provider]} first={index === 0} now={now} />
					))}
				</LimitProviderSection>
			))}
		</div>
	);
}

export function LimitProviderSection({ id, heading: Heading, agent, name, count, checkedAt, now, children }: {
	id: string;
	heading: "h2" | "h3";
	agent: string;
	name: string;
	count: number;
	checkedAt?: string | null;
	now: Date;
	children: ReactNode;
}) {
	const { t, i18n } = useTranslation();
	return (
		<section aria-labelledby={id} className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<Heading id={id} className="inline-flex items-center gap-2 text-control font-medium text-foreground">
					<AgentAvatar provider={agent} decorative className="size-icon-md" />
					{name}
				</Heading>
				<span className="text-xs text-muted-foreground">{t("usage.limits.accounts", { count })}</span>
				{checkedAt ? (
					<span className="ms-auto text-xs text-muted-foreground">{t("usage.limits.checked", { value: formatRelativeTime(checkedAt, now, i18n.language) })}</span>
				) : null}
			</div>
			<div className="grid grid-cols-[minmax(7rem,auto)_5.5rem_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-3">{children}</div>
		</section>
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
	const staleFrom = windows.length > 0 && fetchedAt && (issue || staleReading(fetchedAt, now)) ? t("usage.limits.staleFrom", { value: formatRelativeTime(fetchedAt, now, i18n.language) }) : null;
	return (
		<>
			<div className={cn("col-span-full flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5", !first && "mt-4")} data-usage-account={account.id}>
				<span className="truncate text-control font-medium text-foreground">{agentAccountLabel(account, peers, t)}</span>
				{meta ? <span className="text-xs text-muted-foreground">{meta}</span> : null}
				{issue || staleFrom ? (
					<span className="inline-flex items-center gap-1 text-xs text-muted-foreground" data-account-problem={problem ? account.problemKind ?? "unavailable" : undefined}>
						{needsUser ? <TriangleAlert aria-hidden="true" className="size-icon-sm self-center text-warning" /> : null}
						{[issue, staleFrom].filter(Boolean).join(" · ")}
						{problem?.detail ? <Tooltip><TooltipTrigger asChild><Pressable type="button" className="text-center underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:text-foreground">{t("settings.agentAccounts.problemDetails")}</Pressable></TooltipTrigger><TooltipContent className="max-w-sm break-words font-mono">{problem.detail}</TooltipContent></Tooltip> : null}
					</span>
				) : null}
			</div>
			{windows.map((window) => {
				const countdown = formatCountdown(window.resetsAt, now);
				return <LimitWindowRow key={window.id} window={window} label={window.label} observedAt={staleFrom ? undefined : fetchedAt} harness={harness} now={now} resets={countdown ? t("usage.limits.resetsIn", { value: countdown }) : ""} />;
			})}
			{windows.length === 0 && !issue ? <p className="col-span-full text-xs text-muted-foreground">{t("usage.limits.noWindows")}</p> : null}
		</>
	);
}

export function LimitWindowBar({ label, percent, used, usedAtReset, harness, observation }: {
	observation?: string;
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
			aria-description={observation}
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

function LimitWindowPace({ pace, usedAtReset, now }: { pace: LimitPace; usedAtReset: number | null; now: Date }) {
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

export function LimitWindowRow({ window, label, observedAt, harness, now, resets, resetTitle }: {
	window: LimitObservation & Pick<AgentAccountLimitWindow, "usedPercent" | "resetsAt" | "durationMinutes">;
	label: string;
	observedAt?: string;
	harness: string;
	now: Date;
	resets: string;
	resetTitle?: string;
}) {
	const { t, i18n } = useTranslation();
	const state = limitWindowState(window, now);
	if (state !== "reported") return <>
		<span className="truncate text-control text-foreground">{label}</span>
		<span className="col-span-3 text-xs text-muted-foreground">{t(state === "reset" ? "usage.cloudLimits.resetSince" : "activity.unknown")}</span>
	</>;
	const used = Math.round(usedPercent(window.usedPercent));
	const observation = observationLabel(window, now, t, i18n.language);
	const pace = observedAt && !observation ? limitWindowPace(window, observedAt) : null;
	const usedAtReset = pace ? Math.min(100, pace.atReset) : null;
	const percent = new Intl.NumberFormat(i18n.language, { style: "percent", maximumFractionDigits: 0 }).format(used / 100);
	return (
		<>
			<span className="truncate text-control text-foreground">{label}</span>
			<span className="text-end">
				<span className="text-heading-sm tabular-nums text-foreground">{percent}</span>
				<span className="ms-1 text-xs text-muted-foreground">{t("usage.limits.used")}</span>
			</span>
			<LimitWindowBar observation={observation} label={label} percent={percent} used={used} usedAtReset={usedAtReset} harness={harness} />
			<span className="whitespace-nowrap text-end text-xs tabular-nums text-muted-foreground" title={resetTitle}>
				{resets || t("usage.limits.unknownReset")}
			</span>
			{observation ? <span className="col-span-full -mt-2 text-xs text-warning">{observation}</span> : null}
			{pace ? <LimitWindowPace pace={pace} usedAtReset={usedAtReset} now={now} /> : null}
		</>
	);
}

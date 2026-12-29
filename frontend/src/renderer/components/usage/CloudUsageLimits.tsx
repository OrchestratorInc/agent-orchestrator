import { TriangleAlert } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { cloudAgentAccountName, hasCloudPlanLimits } from "../../hooks/useCloudAgentAccounts";
import { agentLabel } from "../../lib/agent-options";
import type { CloudCpAgentAccount, CloudCpAgentAccountLimitWindow, CloudCpAgentAccountLimits } from "../../lib/cloud-cp";
import { formatResetTime, limitWindowPace, usedPercent } from "../../lib/usage-limits";
import { formatRelativeTime } from "../../lib/usage-format";
import { cn } from "../../lib/utils";
import { AgentAvatar } from "../AgentAvatar";
import { EmptyState } from "../EmptyState";
import { formatPlanName } from "../settings/AgentAccountsSection";
import { CloudCursorLimits } from "./CursorLimits";
import { LimitWindowBar, LimitWindowPace } from "./UsageLimits";

/**
 * The agents whose plan usage AO Cloud reads, in the local Limits view's order.
 * AO Cloud reads an AGY Google login's per-model quota from Cloud Code when it is
 * signed in and on refresh, as it reads a Codex login's usage. A Grok login's
 * arrives only with the Cloud session it was made in.
 */
export const CLOUD_LIMIT_AGENTS = ["codex", "claude-code", "agy", "grok"] as const;

/** Whether AO Cloud reads plan usage for agent's subscription logins. */
export function isCloudLimitAgent(agent: string): boolean {
	return (CLOUD_LIMIT_AGENTS as readonly string[]).includes(agent);
}

/** The grid one account's window rows sit in: label, percent used, bar, reset. */
export const CLOUD_LIMIT_GRID = "grid grid-cols-[minmax(7rem,auto)_5.5rem_minmax(0,1fr)_auto] items-center gap-x-4";

/**
 * A reading older than this may no longer match the plan: Claude's arrives only
 * with the account's own Cloud sessions, and the same login can be used elsewhere.
 */
export const CLOUD_LIMITS_STALE_AFTER_MS = 60 * 60_000;

/**
 * The signed-in user's AO Cloud subscription accounts and their plan usage, as
 * the Limits view shows this computer's logins: one row per limit window with
 * how much is used and when it resets. Without such accounts it says how to add one.
 */
export function CloudUsageLimits({ accounts, limits, now, className, illustration = true }: {
	accounts: readonly CloudCpAgentAccount[];
	limits: readonly CloudCpAgentAccountLimits[];
	now: Date;
	className?: string;
	illustration?: boolean;
}) {
	const { t, i18n } = useTranslation();
	const readings = useMemo(() => new Map(limits.map((reading) => [reading.accountId, reading])), [limits]);
	const groups = useMemo(
		() => CLOUD_LIMIT_AGENTS
			.map((agent) => ({ agent, accounts: accounts.filter((account) => account.agent === agent && hasCloudPlanLimits(account)) }))
			.filter((group) => group.accounts.length > 0),
		[accounts],
	);
	const cursorAccounts = accounts.filter((account) => account.agent === "cursor");
	// Only subscription logins have plan limits: API keys don't.
	if (groups.length === 0 && cursorAccounts.length === 0) {
		return (
			<EmptyState className={cn("flex-1 justify-center pb-empty-offset-y", className)} data-usage-cloud-limits="" scene={illustration ? "usage" : undefined} title={t("usage.cloudLimits.empty.title")} description={t("usage.cloudLimits.empty.body")} />
		);
	}

	return (
		<section aria-labelledby="usage-cloud-limits" className={cn("flex flex-col gap-6", className)} data-usage-cloud-limits="">
			<h2 id="usage-cloud-limits" className="text-control font-medium text-foreground">{t("usage.cloudLimits.title")}</h2>
			{groups.map((group) => {
				const checkedAt = latest(group.accounts.map((account) => readings.get(account.id)?.observedAt));
				return (
					<section key={group.agent} aria-labelledby={`usage-cloud-limits-${group.agent}`} className="flex flex-col gap-4">
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
							<h3 id={`usage-cloud-limits-${group.agent}`} className="inline-flex items-center gap-2 text-control font-medium text-foreground">
								<AgentAvatar provider={group.agent} decorative className="size-4" />
								{agentLabel(group.agent)}
							</h3>
							<span className="text-xs text-muted-foreground">{t("usage.limits.accounts", { count: group.accounts.length })}</span>
							{checkedAt ? (
								<span className="ms-auto text-xs text-muted-foreground">{t("usage.limits.checked", { value: formatRelativeTime(checkedAt, now, i18n.language) })}</span>
							) : null}
						</div>
						<div className={cn(CLOUD_LIMIT_GRID, "gap-y-3")}>
							{group.accounts.map((account, index) => (
								<CloudAccountLimitRows key={account.id} account={account} reading={readings.get(account.id)} first={index === 0} now={now} />
							))}
						</div>
					</section>
				);
			})}
			{cursorAccounts.length > 0 ? <CloudCursorLimits accounts={cursorAccounts} /> : null}
			{groups.length === 0 && accounts.length > cursorAccounts.length ? <p className="text-xs text-muted-foreground">{t("usage.cloudLimits.empty.body")}</p> : null}
		</section>
	);
}

function CloudAccountLimitRows({ account, reading, first, now }: {
	account: CloudCpAgentAccount;
	reading: CloudCpAgentAccountLimits | undefined;
	first: boolean;
	now: Date;
}) {
	const { t, i18n } = useTranslation();
	const windows = reading?.windows ?? [];
	const plan = formatPlanName(account.plan);
	const signedOut = account.validationState === "invalid";
	const { checked, stale, issue } = cloudReadingStatus(reading, signedOut, now, t, i18n.language);
	const meta = [
		plan ? t("settings.codexAccounts.planLabel", { name: plan }) : null,
		account.isDefault ? t("settings.agentAccounts.default") : null,
		checked,
		stale ? t("usage.cloudLimits.stale") : null,
	].filter(Boolean).join(" · ");
	const paceAt = !stale && !issue ? reading?.observedAt : undefined;
	return (
		<>
			<div className={cn("col-span-full flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5", !first && "mt-4")} data-usage-cloud-account={account.id}>
				<span className="truncate text-control font-medium text-foreground">{cloudAgentAccountName(account, t)}</span>
				{meta ? <span className={cn("text-xs", stale ? "text-warning" : "text-muted-foreground")}>{meta}</span> : null}
				{issue ? <CloudReadingIssue issue={issue} /> : null}
			</div>
			{windows.map((window) => <CloudLimitWindowRow key={window.id} window={window} observedAt={paceAt} harness={account.agent} now={now} />)}
			{!reading && !signedOut ? <p className="col-span-full text-xs text-muted-foreground">{t("usage.cloudLimits.noReading")}</p> : null}
			{reading && windows.length === 0 && !issue ? <p className="col-span-full text-xs text-muted-foreground">{t("usage.limits.noWindows")}</p> : null}
		</>
	);
}

/** A reading arrives only with the account's own Cloud use, so it can be stale. */
export function cloudReadingStatus(reading: CloudCpAgentAccountLimits | undefined, signedOut: boolean, now: Date, t: TFunction, language: string) {
	const observedAt = reading?.observedAt;
	const stale = !signedOut && observedAt !== undefined && now.getTime() - new Date(observedAt).getTime() > CLOUD_LIMITS_STALE_AFTER_MS;
	const checked = observedAt && !signedOut ? t("usage.limits.checked", { value: formatRelativeTime(observedAt, now, language) }) : null;
	const limited = limitedUntil(reading, now);
	let issue: string | null = null;
	if (signedOut) {
		issue = observedAt && (reading?.windows ?? []).length > 0
			? `${t("usage.limits.signedOut")} · ${t("usage.limits.staleFrom", { value: formatRelativeTime(observedAt, now, language) })}`
			: t("usage.limits.signedOut");
	} else if (limited) {
		const until = limited === true ? null : formatResetTime(limited, now, language);
		issue = until ? t("usage.cloudLimits.limitReachedUntil", { value: until }) : t("usage.cloudLimits.limitReached");
	}
	return { checked, stale, issue };
}

function CloudReadingIssue({ issue }: { issue: string }) {
	return (
		<span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
			<TriangleAlert aria-hidden="true" className="size-icon-sm self-center text-warning" />
			{issue}
		</span>
	);
}

/** A signed-in account's reading status on its own line, for a screen that names the account elsewhere. */
export function CloudReadingStatusLine({ reading, now, className }: { reading: CloudCpAgentAccountLimits; now: Date; className?: string }) {
	const { t, i18n } = useTranslation();
	const { checked, stale, issue } = cloudReadingStatus(reading, false, now, t, i18n.language);
	const meta = [checked, stale ? t("usage.cloudLimits.stale") : null].filter(Boolean).join(" · ");
	if (!meta && !issue) return null;
	return (
		<div className={cn("flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5", className)}>
			{meta ? <span className={cn("text-xs", stale ? "text-warning" : "text-muted-foreground")}>{meta}</span> : null}
			{issue ? <CloudReadingIssue issue={issue} /> : null}
		</div>
	);
}

export function CloudLimitWindowRow({ window, observedAt, harness, now }: { window: CloudCpAgentAccountLimitWindow; observedAt?: string; harness: string; now: Date }) {
	const { t, i18n } = useTranslation();
	const resetAt = window.resetsAt ? new Date(window.resetsAt) : null;
	// A window that has reset since the reading starts again from nothing.
	const hasReset = resetAt !== null && resetAt.getTime() <= now.getTime();
	const used = hasReset ? 0 : Math.round(usedPercent(window.usedPercent));
	const pace = !hasReset && observedAt ? limitWindowPace(window, observedAt) : null;
	const usedAtReset = pace ? Math.min(100, pace.atReset) : null;
	const label = cloudWindowLabel(window, harness, t);
	const percent = new Intl.NumberFormat(i18n.language, { style: "percent", maximumFractionDigits: 0 }).format(used / 100);
	const resets = formatResetTime(window.resetsAt, now, i18n.language);
	const resetTitle = resetAt && !hasReset
		? new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }).format(resetAt)
		: undefined;
	return (
		<>
			<span className="truncate text-control text-foreground">{label}</span>
			<span className="text-end">
				<span className="text-heading-sm tabular-nums text-foreground">{percent}</span>
				<span className="ms-1 text-xs text-muted-foreground">{t("usage.limits.used")}</span>
			</span>
			<LimitWindowBar label={label} percent={percent} used={used} usedAtReset={usedAtReset} harness={harness} />
			<span className="whitespace-nowrap text-end text-xs tabular-nums text-muted-foreground" title={resetTitle}>
				{hasReset ? t("usage.cloudLimits.resetSince") : resets ? t("usage.cloudLimits.resets", { value: resets }) : ""}
			</span>
			{pace ? <LimitWindowPace pace={pace} usedAtReset={usedAtReset} now={now} /> : null}
		</>
	);
}

/** The plan's usual windows by their length, so they read the same in every language; any other keeps the label the control plane sent. */
export function cloudWindowLabel(window: Pick<CloudCpAgentAccountLimitWindow, "label" | "durationMinutes">, harness: string, t: TFunction): string {
	// agy's windows are one per model; a duration name would make two models' bars look the same.
	if (harness === "agy") return window.label;
	if (window.durationMinutes === 300) return t("usage.cloudLimits.window.fiveHour");
	if (window.durationMinutes === 7 * 24 * 60) return t("usage.cloudLimits.window.weekly");
	return window.label;
}

/** When a refused account can run again: its time, true when refused with no time given, or null once it may run. */
function limitedUntil(reading: CloudCpAgentAccountLimits | undefined, now: Date): string | true | null {
	if (reading?.status !== "rejected") return null;
	if (!reading.limitedUntil) return true;
	return new Date(reading.limitedUntil).getTime() > now.getTime() ? reading.limitedUntil : null;
}

function latest(values: ReadonlyArray<string | undefined>): string | null {
	let best: string | null = null;
	for (const value of values) {
		if (value && (best === null || new Date(value).getTime() > new Date(best).getTime())) best = value;
	}
	return best;
}

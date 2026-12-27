import { TriangleAlert } from "@/components/app-icons";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { cloudAgentAccountName, hasCloudPlanLimits } from "../../hooks/useCloudAgentAccounts";
import { agentLabel } from "../../lib/agent-options";
import type { CloudCpAgentAccount, CloudCpAgentAccountLimitWindow, CloudCpAgentAccountLimits } from "../../lib/cloud-cp";
import { formatResetTime } from "../../lib/usage-limits";
import { cn } from "../../lib/utils";
import { EmptyState } from "../EmptyState";
import { formatPlanName } from "../settings/AgentAccountsSection";
import { LIMIT_GRID, LimitAccount, LimitProvider, LimitWindowRow, ReadingAge } from "./UsageLimits";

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

export function groupCloudLimitAccounts(accounts: readonly CloudCpAgentAccount[]) {
	return CLOUD_LIMIT_AGENTS
		.map((agent) => ({ agent, accounts: accounts.filter((account) => account.agent === agent && hasCloudPlanLimits(account)) }))
		.filter((group) => group.accounts.length > 0);
}

export const CLOUD_LIMIT_GRID = "@container flex flex-col";

/**
 * The signed-in user's AO Cloud subscription accounts and their plan usage, as
 * the Limits view shows this computer's logins: one row per limit window with
 * how much is used and when it resets. Without such accounts it says how to add one.
 */
export function CloudUsageLimits({ accounts, limits, now, className, loading, refreshFailed, illustration = !refreshFailed }: {
	accounts: readonly CloudCpAgentAccount[];
	limits: readonly CloudCpAgentAccountLimits[];
	now: Date;
	className?: string;
	illustration?: boolean;
	loading?: boolean;
	refreshFailed?: boolean;
}) {
	const { t } = useTranslation();
	const readings = useMemo(() => new Map(limits.map((reading) => [reading.accountId, reading])), [limits]);
	const groups = useMemo(() => groupCloudLimitAccounts(accounts), [accounts]);
	// Only subscription logins have plan limits: API keys don't.
	if (groups.length === 0) {
		return (
			<EmptyState className={cn("flex-1 justify-center pb-empty-offset-y", className)} data-usage-cloud-limits="" scene={illustration ? "usage" : undefined} title={t("usage.cloudLimits.empty.title")} description={t("usage.cloudLimits.empty.body")} />
		);
	}

	return (
		<section aria-labelledby="usage-cloud-limits" className={cn("flex flex-col gap-6", className)} data-usage-cloud-limits="">
			<h2 id="usage-cloud-limits" className="text-control font-medium text-foreground">{t("usage.cloudLimits.title")}</h2>
			{groups.map((group) => {
				const single = group.accounts.length === 1 ? group.accounts[0] : undefined;
				const checkedAt = single && single.validationState !== "invalid" && !refreshFailed ? readings.get(single.id)?.observedAt : undefined;
				return (
					<LimitProvider key={group.agent} cloud harness={group.agent} name={agentLabel(group.agent)} count={group.accounts.length} now={now} checkedAt={checkedAt}>
						{group.accounts.map((account) => (
							<CloudAccountLimitRows key={account.id} showAge={!checkedAt} account={account} reading={readings.get(account.id)} loading={loading} refreshFailed={refreshFailed} now={now} />
						))}
					</LimitProvider>
				);
			})}
		</section>
	);
}

function CloudAccountLimitRows({ showAge, account, reading, loading, refreshFailed, now }: {
	showAge: boolean;
	account: CloudCpAgentAccount;
	reading: CloudCpAgentAccountLimits | undefined;
	loading?: boolean;
	refreshFailed?: boolean;
	now: Date;
}) {
	const { t, i18n } = useTranslation();
	const windows = reading?.windows ?? [];
	const plan = formatPlanName(account.plan);
	const signedOut = account.validationState === "invalid";
	const issue = signedOut ? t("usage.limits.signedOut") : limitIssue(reading, now, t, i18n.language);
	const name = cloudAgentAccountName(account, t);
	const meta = [
		plan ? t("settings.codexAccounts.planLabel", { name: plan }) : null,
		account.isDefault ? t("settings.agentAccounts.default") : null,
	].filter(Boolean).join(" · ");
	return (
		<LimitAccount
			cloud
			id={account.id}
			harness={account.agent}
			windows={windows.map((window) => ({ ...window, label: cloudWindowLabel(window, account.agent, t) }))}
			name={account.email && account.email !== name ? `${name} · ${account.email}` : name}
			meta={meta}
			showAge={showAge}
			observedAt={reading?.observedAt}
			now={now}
			refreshing={loading && !signedOut}
			cached={Boolean(signedOut || refreshFailed)}
			issue={issue ? <CloudReadingIssue issue={issue} /> : null}
		/>
	);
}

function limitIssue(reading: CloudCpAgentAccountLimits | undefined, now: Date, t: TFunction, language: string) {
	if (reading?.status !== "rejected") return null;
	if (reading.limitedUntil && Date.parse(reading.limitedUntil) <= now.getTime()) return null;
	const until = formatResetTime(reading.limitedUntil, now, language);
	return until ? t("usage.cloudLimits.limitReachedUntil", { value: until }) : t("usage.cloudLimits.limitReached");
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
	const issue = limitIssue(reading, now, t, i18n.language);
	return (
		<div className={cn("flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5", className)}>
			<ReadingAge observedAt={reading.observedAt} now={now} />
			{issue ? <CloudReadingIssue issue={issue} /> : null}
		</div>
	);
}

export function CloudLimitWindowRow({ window, observedAt, harness, now }: { window: CloudCpAgentAccountLimitWindow; observedAt?: string; harness: string; now: Date }) {
	const { t } = useTranslation();
	return (
		<div className={cn(LIMIT_GRID, "gap-y-2")}>
			<LimitWindowRow cloud window={{ ...window, label: cloudWindowLabel(window, harness, t) }} observedAt={observedAt} harness={harness} now={now} />
		</div>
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

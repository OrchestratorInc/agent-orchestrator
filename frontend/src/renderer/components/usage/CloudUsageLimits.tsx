import { TriangleAlert } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { cloudAgentAccountName, hasCloudPlanLimits } from "../../hooks/useCloudAgentAccounts";
import { agentLabel } from "../../lib/agent-options";
import type { CloudCpAgentAccount, CloudCpAgentAccountLimitWindow, CloudCpAgentAccountLimits } from "../../lib/cloud-cp";
import { formatResetTime, staleReading } from "../../lib/usage-limits";
import { formatRelativeTime } from "../../lib/usage-format";
import { cn } from "../../lib/utils";
import { EmptyState } from "../EmptyState";
import { formatPlanName } from "../settings/AgentAccountsSection";
import { LimitProviderSection, LimitWindowRow } from "./UsageLimits";

/**
 * The agents whose plan usage AO Cloud reads, in the local Limits view's order.
 * Only Codex supports a vendor usage read on demand.
 */
export const CLOUD_LIMIT_AGENTS = ["codex", "claude-code", "agy", "grok"] as const;

/** Whether AO Cloud reads plan usage for agent's subscription logins. */
export function isCloudLimitAgent(agent: string): boolean {
	return (CLOUD_LIMIT_AGENTS as readonly string[]).includes(agent);
}

export function cloudReadingFor(account: CloudCpAgentAccount, reading?: CloudCpAgentAccountLimits) {
	if (!reading || reading.accountId !== account.id || reading.agent !== account.agent || !hasCloudPlanLimits(account)) return;
	const observed = Date.parse(reading.observedAt);
	if (!Number.isFinite(observed)) return;
	// A setup token is replaced on sign-in. Renewable providers can advance
	// validatedAt without changing logins, so their readings remain applicable.
	const login = account.agent === "claude-code" && account.credentialType === "oauth_token" && account.validatedAt != null
		? Date.parse(account.validatedAt) : undefined;
	if (login !== undefined && (!Number.isFinite(login) || observed < login)) return;
	const windows = reading.windows.flatMap((window) => {
		// A usage endpoint returns the whole snapshot. Response headers can
		// omit windows, so the report time cannot date a legacy measurement.
		const at = window.observedAt ?? (reading.source === "usage_endpoint" ? reading.observedAt : undefined);
		const measured = at ? Date.parse(at) : NaN;
		if (login !== undefined && measured < login) return [];
		const previousObservation = measured === observed ? undefined : measured < observed ? at : null;
		return [{ ...window, previousObservation }];
	});
	return { ...reading, windows };
}

/** Keep a missing observation in the snapshot so another login cannot stand in for it. */
export function cloudReadingTimes(accounts: readonly CloudCpAgentAccount[], limits: readonly CloudCpAgentAccountLimits[] | null | undefined) {
	const readings = new Map(limits?.map((reading) => [reading.accountId, reading]));
	const times = new Map<string, string | undefined>();
	for (const account of accounts) {
		if (account.validationState === "invalid" || !isCloudLimitAgent(account.agent) || !hasCloudPlanLimits(account)) continue;
		times.set(account.id, cloudReadingFor(account, readings.get(account.id))?.observedAt);
	}
	return times;
}

export function cloudRefreshMessage(accounts: readonly CloudCpAgentAccount[], before: readonly CloudCpAgentAccountLimits[] | null | undefined, after: readonly CloudCpAgentAccountLimits[] | null | undefined, t: TFunction) {
	if (after === undefined) return;
	if (after === null) return t("usage.cloudLimits.unavailable.title");
	const prior = new Map(before?.map((row) => [row.accountId, row]));
	const current = new Map(after.map((row) => [row.accountId, row]));
	let newer = false;
	for (const account of accounts) {
		if (account.validationState === "invalid" || !isCloudLimitAgent(account.agent)) continue;
		const next = cloudReadingFor(account, current.get(account.id));
		if (!next) continue;
		const old = cloudReadingFor(account, prior.get(account.id));
		if (old && Date.parse(next.observedAt) < Date.parse(old.observedAt)) continue;
		const advanced = !old || Date.parse(next.observedAt) > Date.parse(old.observedAt);
		if (!advanced && !next.windows.some((window) => {
			if (!window.observedAt) return false;
			const previous = old.windows.find((item) => item.id === window.id)?.observedAt;
			return !previous || Date.parse(window.observedAt) > Date.parse(previous);
		})) continue;
		if (!next.windows.length || next.windows.some((window) => window.previousObservation !== undefined)) {
			return t("usage.cloudLimits.reportUpdated");
		}
		newer = true;
	}
	return t(newer ? "usage.limits.newReading" : "usage.limits.unchanged");
}

export function SessionUsageHint() {
	const { t } = useTranslation();
	return <p className="col-span-full text-xs text-muted-foreground">{t("usage.cloudLimits.sessionHint")}</p>;
}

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
	const { t } = useTranslation();
	const readings = useMemo(() => new Map(limits.map((reading) => [reading.accountId, reading])), [limits]);
	const groups = useMemo(
		() => CLOUD_LIMIT_AGENTS
			.map((agent) => ({ agent, accounts: accounts.filter((account) => account.agent === agent && hasCloudPlanLimits(account)) }))
			.filter((group) => group.accounts.length > 0),
		[accounts],
	);
	// Only subscription logins have plan limits: API keys don't.
	if (groups.length === 0) {
		return (
			<EmptyState className={cn("flex-1 justify-center pb-empty-offset-y", className)} data-usage-cloud-limits="" scene={illustration ? "usage" : undefined} title={t("usage.cloudLimits.empty.title")} description={t("usage.cloudLimits.empty.body")} />
		);
	}

	return (
		<section aria-labelledby="usage-cloud-limits" className={cn("flex flex-col gap-6", className)} data-usage-cloud-limits="">
			<h2 id="usage-cloud-limits" className="text-control font-medium text-foreground">{t("usage.cloudLimits.title")}</h2>
			{groups.map((group) => (
				<LimitProviderSection key={group.agent} id={`usage-cloud-limits-${group.agent}`} heading="h3" agent={group.agent} name={agentLabel(group.agent)} count={group.accounts.length} now={now}>
					{group.agent !== "codex" ? <SessionUsageHint /> : null}
					{group.accounts.map((account, index) => (
						<CloudAccountLimitRows key={account.id} account={account} reading={cloudReadingFor(account, readings.get(account.id))} first={index === 0} now={now} />
					))}
				</LimitProviderSection>
			))}
		</section>
	);
}

function CloudAccountLimitRows({ account, reading, first, now }: {
	account: CloudCpAgentAccount;
	reading: ReturnType<typeof cloudReadingFor>;
	first: boolean;
	now: Date;
}) {
	const { t, i18n } = useTranslation();
	const windows = reading?.windows ?? [];
	const plan = formatPlanName(account.plan);
	const signedOut = account.validationState === "invalid";
	const { checked, stale, issue } = cloudReadingStatus(reading, signedOut, now, t, i18n.language);
	const meta = [
		account.name && account.name !== account.email ? account.email : null,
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
			{windows.map((window) => {
				const resets = formatResetTime(window.resetsAt, now, i18n.language);
				return <LimitWindowRow key={window.id} window={window} label={cloudWindowLabel(window, account.agent, t)} observedAt={paceAt} harness={account.agent} now={now} resets={resets ? t("usage.cloudLimits.resets", { value: resets }) : ""}
					resetTitle={resets && window.resetsAt ? new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }).format(new Date(window.resetsAt)) : undefined} />;
			})}
			{!reading && !signedOut ? <p className="col-span-full text-xs text-muted-foreground">{t("usage.cloudLimits.noReading")}</p> : null}
			{reading && windows.length === 0 && !issue ? <p className="col-span-full text-xs text-muted-foreground">{t("usage.limits.noWindows")}</p> : null}
		</>
	);
}

/** A reading arrives only with the account's own Cloud use, so it can be stale. */
export function cloudReadingStatus(reading: CloudCpAgentAccountLimits | undefined, signedOut: boolean, now: Date, t: TFunction, language: string) {
	const observedAt = reading?.observedAt;
	const stale = !signedOut && observedAt !== undefined && staleReading(observedAt, now);
	const checked = observedAt && !signedOut ? t("usage.cloudLimits.observed", { value: formatRelativeTime(observedAt, now, language) }) : null;
	const limited = limitedUntil(reading, now);
	let issue: string | null = null;
	if (signedOut) {
		issue = observedAt && (reading?.windows ?? []).length > 0
			? `${t("usage.limits.signedOut")} · ${t("usage.cloudLimits.observed", { value: formatRelativeTime(observedAt, now, language) })}`
			: t("usage.limits.signedOut");
	} else if (limited && !(limited === true && stale)) {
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
	const meta = [checked, stale ? t("usage.cloudLimits.stale") : null, !reading.windows.length && !issue ? t("usage.limits.noWindows") : null].filter(Boolean).join(" · ");
	if (!meta && !issue) return null;
	return (
		<div className={cn("flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5", className)}>
			{meta ? <span className={cn("text-xs", stale ? "text-warning" : "text-muted-foreground")}>{meta}</span> : null}
			{issue ? <CloudReadingIssue issue={issue} /> : null}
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

/** When a refused account can run again: its time, true when refused with no time given, or null once it may run. */
function limitedUntil(reading: CloudCpAgentAccountLimits | undefined, now: Date): string | true | null {
	if (reading?.status !== "rejected") return null;
	if (!reading.limitedUntil) return true;
	return new Date(reading.limitedUntil).getTime() > now.getTime() ? reading.limitedUntil : null;
}

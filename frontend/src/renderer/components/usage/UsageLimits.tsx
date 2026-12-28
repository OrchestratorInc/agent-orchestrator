import { TriangleAlert } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { agentAccountLabel, agentAccountProviderHarness, agentAccountProviderNames, describeAccountProblem, type AgentAccount, type AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { agentTone } from "../../lib/agent-tone";
import { formatCountdown, groupAccounts, headroomPercent, limitWindowPace, providerPool, type LimitPace, type WindowPool } from "../../lib/usage-limits";
import { formatRelativeTime } from "../../lib/usage-format";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { AgentAvatar } from "../AgentAvatar";
import { EmptyState } from "../EmptyState";
import { formatPlanName } from "../settings/AgentAccountsSection";
import { Button } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { Pressable } from "../ui/pressable";
import { LocalCursorLimits } from "./CursorLimits";

export function usedTone(used: number): string | null {
	return used >= 100 ? "bg-error" : used >= 75 ? "bg-warning" : null;
}

/** Text tone for the room left: red once empty, amber at a quarter or less. */
function leftTone(left: number): string {
	return left <= 0 ? "text-error" : left <= 25 ? "text-warning" : "text-foreground";
}

function formatPercent(value: number, locale: string, digits = 0): string {
	return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: digits }).format(value / 100);
}

function LimitFill({ percent, tone, harness }: { percent: number; tone: string | null; harness: string }) {
	return <div className={cn("h-full rounded-full", tone)} style={{ width: `${percent}%`, backgroundColor: tone ? undefined : agentTone(harness) }} />;
}

/** The bar Cloud Limits draws per window: share used, with the pace marker. */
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
			<LimitFill percent={used} tone={tone} harness={harness} />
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
		<div className="flex flex-col gap-8">
			{providers.map((entry) => {
				const harness = agentAccountProviderHarness[entry.provider];
				// A pool of one account is that account, so it only shows with two or more.
				const pooled = entry.accounts.length > 1 ? providerPool(entry.accounts) : null;
				// One row per limit, in the order the accounts report them.
				const limits = [...new Set(entry.accounts.flatMap((account) => (account.limits?.windows ?? []).map((window) => window.label)))];
				return (
					<section key={entry.provider} aria-labelledby={`usage-limits-${entry.provider}`} className="flex flex-col gap-2">
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
							<h2 id={`usage-limits-${entry.provider}`} className="inline-flex items-center gap-2 text-control font-medium text-foreground">
								<AgentAvatar provider={harness} decorative className="size-4" />
								{agentAccountProviderNames[entry.provider]}
							</h2>
							<span className="text-xs text-muted-foreground">{t("usage.limits.accounts", { count: entry.accounts.length })}</span>
							{entry.checkedAt ? (
								<span className="ms-auto text-xs text-muted-foreground">{t("usage.limits.checked", { value: formatRelativeTime(entry.checkedAt, now, i18n.language) })}</span>
							) : null}
						</div>
						<div className="rounded-lg bg-card px-2 [&_tr]:border-border">
							<Table className="table-fixed">
								<TableHeader>
									<TableRow>
										<TableHead className="h-auto w-44 align-bottom"><span className="block py-2.5 text-xs font-normal text-muted-foreground">{t("usage.limits.column.limit")}</span></TableHead>
										{pooled ? <TableHead className="h-auto align-bottom"><span className="block py-2.5 text-control">{t("usage.limits.allAccounts")}</span></TableHead> : null}
										{entry.accounts.map((account) => <AccountHeading key={account.id} account={account} peers={entry.accounts} now={now} />)}
									</TableRow>
								</TableHeader>
								<TableBody>
									{limits.map((label) => (
										<TableRow key={label} data-usage-limit={label}>
											<TableCell className="align-top"><span className="block truncate py-0.5 text-control text-foreground" title={label}>{label}</span></TableCell>
											{pooled ? <PoolCell pool={pooled.find((candidate) => candidate.label === label)} harness={harness} /> : null}
											{entry.accounts.map((account) => {
												const window = account.limits?.windows?.find((candidate) => candidate.label === label);
												return (
													<TableCell key={account.id} className="align-top whitespace-normal">
														{window ? <WindowCell window={window} account={agentAccountLabel(account, entry.accounts, t)} fetchedAt={account.limits?.fetchedAt} harness={harness} now={now} /> : null}
													</TableCell>
												);
											})}
										</TableRow>
									))}
								</TableBody>
							</Table>
						</div>
					</section>
				);
			})}
			{cursorSignedIn ? <LocalCursorLimits /> : null}
			{providers.length === 0 && accounts.length > 0 ? <p className="text-xs text-muted-foreground">{t("usage.limits.emptyBody")}</p> : null}
		</div>
	);
}

/** One limit added up across the accounts, each worth 100%. */
function PoolCell({ pool, harness }: { pool?: WindowPool; harness: string }) {
	const { t, i18n } = useTranslation();
	if (!pool) return <TableCell />;
	const share = (pool.left / pool.total) * 100;
	return (
		<TableCell className="align-top whitespace-normal" data-usage-pool={pool.label}>
			<div className="flex min-w-0 flex-col gap-1.5 py-0.5">
				<p className="flex flex-wrap items-baseline gap-x-1.5">
					<span className={cn("text-control font-medium tabular-nums", leftTone(share))}>{formatPercent(pool.left, i18n.language)}</span>
					<span className="text-xs text-muted-foreground">{t("usage.limits.poolOf", { value: formatPercent(pool.total, i18n.language) })}</span>
				</p>
				<div aria-hidden="true" className="h-1.5 min-w-0 overflow-hidden rounded-full bg-muted">
					<LimitFill percent={share} tone={usedTone(100 - share)} harness={harness} />
				</div>
			</div>
		</TableCell>
	);
}

/** An account's column heading: who it is, its plan, and anything wrong with it. */
function AccountHeading({ account, peers, now }: { account: AgentAccount; peers: readonly AgentAccount[]; now: Date }) {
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
		<TableHead className="h-auto align-bottom whitespace-normal" data-usage-account={account.id}>
			<div className="flex min-w-0 flex-col gap-0.5 py-2.5">
				<span className="truncate text-control font-medium text-foreground" title={agentAccountLabel(account, peers, t)}>{agentAccountLabel(account, peers, t)}</span>
				{meta ? <span className="text-xs font-normal text-muted-foreground">{meta}</span> : null}
				{issue ? (
					<span className="inline-flex flex-wrap items-center gap-1 text-xs font-normal text-muted-foreground" data-account-problem={problem ? account.problemKind ?? "unavailable" : undefined}>
						{needsUser ? <TriangleAlert aria-hidden="true" className="size-icon-sm self-center text-warning" /> : null}
						{staleFrom ? `${issue} · ${staleFrom}` : issue}
						{problem?.detail ? <Tooltip><TooltipTrigger asChild><Pressable type="button" className="text-center underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:text-foreground">{t("settings.agentAccounts.problemDetails")}</Pressable></TooltipTrigger><TooltipContent className="max-w-sm break-words font-mono">{problem.detail}</TooltipContent></Tooltip> : null}
					</span>
				) : windows.length === 0 ? <span className="text-xs font-normal text-muted-foreground">{t("usage.limits.noWindows")}</span> : null}
			</div>
		</TableHead>
	);
}

function WindowCell({ window, account, fetchedAt, harness, now }: { window: AgentAccountLimitWindow; account: string; fetchedAt?: string; harness: string; now: Date }) {
	const { t, i18n } = useTranslation();
	const left = Math.round(headroomPercent(window.usedPercent));
	const pace = fetchedAt ? limitWindowPace(window, fetchedAt) : null;
	const countdown = formatCountdown(window.resetsAt, now);
	const runsOutIn = pace?.runsOutAt ? formatCountdown(pace.runsOutAt.toISOString(), now) : null;
	const percent = formatPercent(left, i18n.language);
	return (
		<div className="flex min-w-0 flex-col gap-1 py-0.5">
			<div className="flex items-center gap-2">
				<div
					role="progressbar"
					aria-label={t("usage.limits.barLabelLeft", { window: `${account} · ${window.label}`, value: percent })}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={left}
					className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
				>
					<LimitFill percent={left} tone={usedTone(100 - left)} harness={harness} />
				</div>
				<span className={cn("w-10 shrink-0 text-end text-xs tabular-nums", left <= 25 ? leftTone(left) : "text-muted-foreground")}>{percent}</span>
			</div>
			{pace?.runsOutAt ? (
				<span className="flex items-start gap-1 text-xs tabular-nums text-warning">
					<TriangleAlert aria-hidden="true" className="mt-0.5 size-icon-sm shrink-0" />
					{runsOutIn ? t("usage.limits.paceRunsOut", { value: runsOutIn }) : t("usage.limits.paceRanOut")}
				</span>
			) : countdown ? (
				<span className="text-xs tabular-nums text-passive">{t("usage.limits.resetsIn", { value: countdown })}</span>
			) : null}
		</div>
	);
}

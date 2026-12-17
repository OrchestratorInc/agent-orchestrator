import { TriangleAlert } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { agentAccountLabel, agentAccountProviderHarness, agentAccountProviderNames, describeAccountProblem, type AgentAccount, type AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { agentTone } from "../../lib/agent-tone";
import { formatCountdown, groupAccounts, headroomPercent, limitWindowPace, providerPool, type LimitPace, type ProviderPool } from "../../lib/usage-limits";
import { formatRelativeTime } from "../../lib/usage-format";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { AgentAvatar } from "../AgentAvatar";
import { formatPlanName } from "../settings/AgentAccountsSection";
import { Button } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { Pressable } from "../ui/pressable";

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

/** One answer: a single value, or one part per window, each with its own tone. */
type StatPart = { text: string; tone?: string };
type PoolStat = { key: string; label: string; value: string | StatPart[]; tone?: string };

/**
 * What a provider's accounts add up to, in display order. Each answer comes from
 * the accounts' reported windows and the pace they are on; add, drop or reorder one here.
 */
function poolStats(pool: ProviderPool, peers: readonly AgentAccount[], now: Date, t: TFunction, locale: string): PoolStat[] {
	const countdown = (at: Date) => formatCountdown(at.toISOString(), now);
	const { firstEmpty, nextReset } = pool;
	const firstIn = firstEmpty?.at ? countdown(firstEmpty.at) : null;
	const resetIn = nextReset ? countdown(nextReset.at) : null;
	const notReported = t("usage.limits.notReported");
	const perWindow = (part: (window: ProviderPool["windows"][number]) => StatPart | null): string | StatPart[] => {
		const parts = pool.windows.flatMap((window) => {
			const value = part(window);
			return value ? [{ ...value, text: t("usage.limits.windowValue", { window: window.label, value: value.text }) }] : [];
		});
		return parts.length > 0 ? parts : notReported;
	};
	const emptyPart = (window: ProviderPool["windows"][number]): StatPart | null => {
		if (window.left <= 0) return { text: t("usage.limits.emptyNow"), tone: "text-error" };
		if (window.emptyAt === null) return null;
		if (window.emptyAt === "afterReset") return { text: t("usage.limits.notBeforeReset") };
		const left = countdown(window.emptyAt);
		return left ? { text: t("usage.limits.inTime", { value: left }), tone: "text-warning" } : { text: t("usage.limits.emptyNow"), tone: "text-error" };
	};
	const stats: PoolStat[] = [
		{ key: "poolEmpty", label: t("usage.limits.poolEmpty"), value: perWindow(emptyPart) },
		{
			key: "firstEmpty",
			label: t("usage.limits.firstEmpty"),
			...(!firstEmpty ? { value: t("usage.limits.noneBeforeReset") }
				: firstIn ? { value: t("usage.limits.accountEmptyIn", { account: agentAccountLabel(firstEmpty.account, peers, t), window: firstEmpty.label, value: firstIn }), tone: "text-warning" }
				: { value: t("usage.limits.accountEmptyNow", { account: agentAccountLabel(firstEmpty.account, peers, t), window: firstEmpty.label }), tone: "text-error" }),
		},
	];
	if (nextReset && resetIn) {
		stats.push({ key: "nextReset", label: t("usage.limits.nextReset"), value: t("usage.limits.refill", { window: nextReset.label, value: formatPercent(nextReset.refill, locale), time: resetIn }) });
	}
	stats.push({
		key: "burn",
		label: t("usage.limits.burn"),
		value: perWindow((window) => (window.perHour === null ? null : { text: t("usage.limits.burnValue", { value: formatPercent(window.perHour, locale, 1) }) })),
	});
	return stats;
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

export function UsageLimits({ accounts, now }: { accounts: readonly AgentAccount[]; now: Date }) {
	const { t, i18n } = useTranslation();
	const providers = useMemo(() => groupAccounts(accounts), [accounts]);
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);

	if (providers.length === 0) {
		return (
			<div className="flex flex-col items-center gap-2 py-16 text-center">
				<p className="text-control font-medium text-foreground">{t("usage.limits.empty")}</p>
				<p className="max-w-sm text-xs text-muted-foreground">{t("usage.limits.emptyBody")}</p>
				<Button variant="ghost" size="sm" onClick={() => openGlobalSettings("harness")}>{t("usage.limits.openSettings")}</Button>
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-8">
			{providers.map((entry) => {
				const harness = agentAccountProviderHarness[entry.provider];
				// A pool of one account is that account, so it only shows with two or more.
				const pooled = entry.accounts.length > 1 ? providerPool(entry.accounts, now) : null;
				// One column per window name, in the order the accounts report them.
				const columns = [...new Set(entry.accounts.flatMap((account) => (account.limits?.windows ?? []).map((window) => window.label)))];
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
						<div className="flex flex-col rounded-lg bg-card">
							{pooled ? <PoolAnswers pool={pooled} peers={entry.accounts} now={now} /> : null}
							<div className={cn("px-2", pooled && "border-t border-border")}>
								<Table className="table-fixed">
									<TableHeader>
										<TableRow className="border-border hover:bg-transparent">
											<TableHead className="w-[32%] text-xs font-normal text-muted-foreground">{t("usage.limits.column.account")}</TableHead>
											{columns.map((label) => <TableHead key={label} className="truncate text-xs font-normal text-muted-foreground" title={label}>{label}</TableHead>)}
										</TableRow>
									</TableHeader>
									<TableBody>
										{pooled ? <PoolRow pool={pooled} columns={columns} harness={harness} /> : null}
										{entry.accounts.map((account) => (
											<AccountRow key={account.id} account={account} peers={entry.accounts} columns={columns} harness={harness} now={now} />
										))}
									</TableBody>
								</Table>
							</div>
						</div>
					</section>
				);
			})}
		</div>
	);
}

/** What the accounts add up to: when each pool runs dry, who runs out first, the next reset, and the pace. */
function PoolAnswers({ pool, peers, now }: { pool: ProviderPool; peers: readonly AgentAccount[]; now: Date }) {
	const { t, i18n } = useTranslation();
	return (
		<dl className="grid grid-cols-1 gap-x-10 gap-y-3 px-4 py-3 sm:grid-cols-2" data-usage-pool>
			{poolStats(pool, peers, now, t, i18n.language).map((stat) => (
				<div key={stat.key} className="flex min-w-0 flex-col gap-0.5" data-usage-pool-stat={stat.key}>
					<dt className="text-xs text-muted-foreground">{stat.label}</dt>
					<dd className={cn("break-words text-control tabular-nums", stat.tone ?? "text-foreground")}>
						{typeof stat.value === "string" ? stat.value : stat.value.map((part, index) => (
							<span key={part.text}>
								{index > 0 ? " · " : null}
								<span className={part.tone}>{part.text}</span>
							</span>
						))}
					</dd>
				</div>
			))}
		</dl>
	);
}

/** The accounts added up per window, each worth 100%, aligned with the window columns. */
function PoolRow({ pool, columns, harness }: { pool: ProviderPool; columns: readonly string[]; harness: string }) {
	const { t, i18n } = useTranslation();
	return (
		<TableRow className="border-border hover:bg-transparent" data-usage-pool-row>
			<TableCell className="py-2.5 align-top text-control font-medium text-foreground">{t("usage.limits.allAccounts")}</TableCell>
			{columns.map((label) => {
				const window = pool.windows.find((candidate) => candidate.label === label);
				if (!window) return <TableCell key={label} />;
				const share = (window.left / window.total) * 100;
				const fill = usedTone(100 - share);
				return (
					<TableCell key={label} className="py-2.5 align-top whitespace-normal">
						<div className="flex min-w-0 flex-col gap-1.5">
							<p className="flex items-baseline gap-1.5">
								<span className={cn("text-control font-medium tabular-nums", leftTone(share))}>{formatPercent(window.left, i18n.language)}</span>
								<span className="text-xs text-muted-foreground">{t("usage.limits.poolOf", { value: formatPercent(window.total, i18n.language) })}</span>
							</p>
							<div aria-hidden="true" className="h-1.5 min-w-0 overflow-hidden rounded-full bg-muted">
								<div className={cn("h-full rounded-full", fill)} style={{ width: `${share}%`, backgroundColor: fill ? undefined : agentTone(harness) }} />
							</div>
						</div>
					</TableCell>
				);
			})}
		</TableRow>
	);
}

function AccountRow({ account, peers, columns, harness, now }: { account: AgentAccount; peers: readonly AgentAccount[]; columns: readonly string[]; harness: string; now: Date }) {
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
		<TableRow className="border-border hover:bg-transparent" data-usage-account={account.id}>
			<TableCell className="py-2.5 align-top">
				<div className="flex min-w-0 flex-col gap-0.5">
					<span className="truncate text-control font-medium text-foreground">{agentAccountLabel(account, peers, t)}</span>
					{meta ? <span className="truncate text-xs text-muted-foreground">{meta}</span> : null}
					{issue ? (
						<span className="inline-flex flex-wrap items-center gap-1 text-xs text-muted-foreground" data-account-problem={problem ? account.problemKind ?? "unavailable" : undefined}>
							{needsUser ? <TriangleAlert aria-hidden="true" className="size-icon-sm self-center text-warning" /> : null}
							{staleFrom ? `${issue} · ${staleFrom}` : issue}
							{problem?.detail ? <Tooltip><TooltipTrigger asChild><Pressable type="button" className="text-center underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:text-foreground">{t("settings.agentAccounts.problemDetails")}</Pressable></TooltipTrigger><TooltipContent className="max-w-sm break-words font-mono">{problem.detail}</TooltipContent></Tooltip> : null}
						</span>
					) : null}
				</div>
			</TableCell>
			{windows.length === 0 ? (
				<TableCell colSpan={Math.max(1, columns.length)} className="py-2.5 align-top text-xs text-muted-foreground">{issue ? null : t("usage.limits.noWindows")}</TableCell>
			) : columns.map((label) => {
				const window = windows.find((candidate) => candidate.label === label);
				return <TableCell key={label} className="py-2.5 align-top whitespace-normal">{window ? <WindowCell window={window} fetchedAt={fetchedAt} harness={harness} now={now} /> : null}</TableCell>;
			})}
		</TableRow>
	);
}

function WindowCell({ window, fetchedAt, harness, now }: { window: AgentAccountLimitWindow; fetchedAt?: string; harness: string; now: Date }) {
	const { t, i18n } = useTranslation();
	const left = Math.round(headroomPercent(window.usedPercent));
	const fill = usedTone(100 - left);
	const pace = fetchedAt ? limitWindowPace(window, fetchedAt) : null;
	const countdown = formatCountdown(window.resetsAt, now);
	const runsOutIn = pace?.runsOutAt ? formatCountdown(pace.runsOutAt.toISOString(), now) : null;
	const percent = formatPercent(left, i18n.language);
	return (
		<div className="flex min-w-0 flex-col gap-1">
			<div className="flex items-center gap-2">
				<div
					role="progressbar"
					aria-label={t("usage.limits.barLabelLeft", { window: window.label, value: percent })}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={left}
					className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
				>
					<div className={cn("h-full rounded-full", fill)} style={{ width: `${left}%`, backgroundColor: fill ? undefined : agentTone(harness) }} />
				</div>
				<span className={cn("w-10 shrink-0 text-end text-xs tabular-nums", left <= 25 ? leftTone(left) : "text-muted-foreground")}>{percent}</span>
			</div>
			{pace?.runsOutAt ? (
				<span className="flex items-start gap-1 text-xs tabular-nums text-warning">
					<TriangleAlert aria-hidden="true" className="mt-0.5 size-icon-sm shrink-0" />
					{runsOutIn ? t("usage.limits.paceRunsOut", { value: runsOutIn }) : t("usage.limits.paceRanOut")}
				</span>
			) : countdown ? (
				<span className="truncate text-xs tabular-nums text-passive">{t("usage.limits.resetsIn", { value: countdown })}</span>
			) : null}
		</div>
	);
}

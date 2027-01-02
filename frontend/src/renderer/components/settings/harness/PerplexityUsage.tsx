import { ExternalLink, RefreshCw } from "@/components/app-icons";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { components } from "../../../../api/schema";
import { aoBridge } from "../../../lib/bridge";
import { formatRelativeTime } from "../../../lib/usage-format";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { LimitWindowBar } from "../../usage/UsageLimits";
import { formatPlanName } from "../AgentAccountsSection";
import { HARNESS_CARD_ROW_CLASS, HarnessDetailGroup } from "./harness-ui";

type Usage = components["schemas"]["AgentAccountBalance"];

export type PerplexityUsageReading = {
	details?: Usage;
	text?: string;
	plan?: string;
	checkedAt?: string | null;
};

type UsageRow = {
	id: string;
	label: string;
	value?: string;
	used?: number;
	note?: string;
	warning?: boolean;
};

const USAGE_PAGE = "https://www.perplexity.ai/account/usage";

// Rows follow Perplexity's spending order and show only amounts the CLI reported.
export function PerplexityUsage({ reading, checking, onRefresh }: { reading: PerplexityUsageReading; checking?: boolean; onRefresh?: () => void }) {
	const { t, i18n } = useTranslation();
	const { details, text, checkedAt } = reading;
	const plan = formatPlanName(reading.plan);
	const meta = [
		plan ? t("settings.codexAccounts.planLabel", { name: plan }) : null,
		details?.seat ? t("settings.harness.perplexityUsage.organizationSeat") : null,
	].filter(Boolean).join(" · ");
	const age = checkedAt ? formatRelativeTime(checkedAt, new Date(), i18n.language) : "";
	const rows = details ? usageRows(details, reading.plan, t, i18n.language) : [];
	return <HarnessDetailGroup
		title={t("settings.harness.usage")}
		action={<div className="flex items-center gap-1">
			{onRefresh ? <Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="ghost" loading={checking} aria-label={t("settings.harness.perplexityUsage.refresh")} onClick={onRefresh}><RefreshCw aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t("settings.harness.perplexityUsage.refresh")}</TooltipContent></Tooltip> : null}
			<Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="ghost" aria-label={t("settings.harness.perplexityUsage.openPage")} onClick={() => void aoBridge.app.openExternal(USAGE_PAGE)}><ExternalLink aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t("settings.harness.perplexityUsage.openPage")}</TooltipContent></Tooltip>
		</div>}
	>
		{meta || age ? <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3 py-2 text-xs">
			<span className="font-medium text-foreground">{meta}</span>
			{age ? <span className="text-muted-foreground">{t("settings.agentAccounts.updatedAt", { value: age })}</span> : null}
		</div> : null}
		{rows.map((row) => <UsageRowView key={row.id} row={row} locale={i18n.language} />)}
		{!details ? <div className="space-y-1 px-3 py-2.5 text-xs">
			{text ? <>
				{text.split(" · ").map((line) => <p key={line} className="break-words text-foreground">{line}</p>)}
				<p className="text-muted-foreground">{t("settings.harness.perplexityUsage.cliText")}</p>
			</> : <p className="text-muted-foreground">{t("settings.harness.perplexityUsage.unavailable")}</p>}
		</div> : null}
	</HarnessDetailGroup>;
}

function UsageRowView({ row, locale }: { row: UsageRow; locale: string }) {
	const used = row.used === undefined ? undefined : Math.round(Math.max(0, Math.min(100, row.used)));
	return <div data-perplexity-usage={row.id} className={cn(HARNESS_CARD_ROW_CLASS, "flex-col items-stretch gap-2")}>
		<div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
			<span className="text-sm text-foreground">{row.label}</span>
			{row.value ? <span className="text-xs tabular-nums text-foreground">{row.value}</span> : null}
		</div>
		{used === undefined ? null : <LimitWindowBar label={row.label} percent={formatPercent(used, locale)} used={used} usedAtReset={null} harness="perplexity" />}
		{row.note ? <p className={cn("text-pretty text-xs", row.warning ? "text-warning" : "text-muted-foreground")}>{row.note}</p> : null}
	</div>;
}

const includedLabels = {
	weekly: "settings.harness.perplexityUsage.weekly",
	instant: "settings.harness.perplexityUsage.instant",
	higher_modes: "settings.harness.perplexityUsage.higherModes",
} as const;

function usageRows(usage: Usage, plan: string | undefined, t: TFunction, locale: string): UsageRow[] {
	const { bonus, included = [], seat, pool, credits } = usage;
	const amount = (used: number, total: number) => ({
		value: t("settings.harness.perplexityUsage.usedOfTotal", { used: formatCredits(used, locale), total: formatCredits(total, locale) }),
		used: total > 0 ? used / total * 100 : undefined,
	});
	const rows: UsageRow[] = [];
	if (bonus) rows.push({ id: "bonus", label: "Perplexity for Engineering", ...amount(bonus.used, bonus.total), note: t("settings.harness.perplexityUsage.bonusNote") });
	for (const item of included) {
		const reset = formatReset(item.resetsAt, locale);
		rows.push({
			id: item.kind, label: t(includedLabels[item.kind]), used: item.usedPercent,
			value: t("settings.codexAccounts.percentUsed", { value: formatPercent(item.usedPercent, locale) }),
			note: reset ? t("settings.codexAccounts.capacityResets", { value: reset })
				: t(item.usedPercent > 0 ? "settings.harness.perplexityUsage.resetUnknown" : "settings.harness.perplexityUsage.notStarted"),
		});
	}
	if (usage.includedUnavailable) rows.push({ id: "included-unavailable", label: t("settings.harness.perplexityUsage.weekly"), note: t("settings.harness.perplexityUsage.includedUnavailable") });
	if (seat) {
		const empty = seat.total <= 0 && seat.used <= 0;
		const spent = seat.used >= seat.total;
		const bonusLeft = Boolean(bonus && bonus.used < bonus.total);
		const poolUsable = Boolean(pool && !pool.depleted && (pool.cap == null || pool.used < pool.cap));
		rows.push({
			id: "seat", label: t("settings.harness.perplexityUsage.seat"),
			...(empty ? { value: t("settings.harness.perplexityUsage.seatNone") } : amount(seat.used, seat.total)),
			note: spent && poolUsable && !bonusLeft ? t("settings.harness.perplexityUsage.usesPool")
				: empty ? undefined : t("settings.harness.perplexityUsage.seatRefresh"),
		});
	}
	const limitReached = pool?.cap != null && pool.used >= pool.cap && (!seat || seat.used >= seat.total);
	if (pool) rows.push({
		id: "pool", label: t("settings.harness.perplexityUsage.pool"),
		...(pool.cap == null ? { value: t("settings.harness.perplexityUsage.creditsUsed", { value: formatCredits(pool.used, locale) }) } : amount(pool.used, pool.cap)),
		note: t(pool.depleted ? "settings.harness.perplexityUsage.poolDepleted" : pool.cap == null ? "settings.harness.perplexityUsage.poolNoCap" : limitReached ? "settings.harness.perplexityUsage.poolCapReached" : "settings.harness.perplexityUsage.poolCap"),
		warning: pool.depleted || limitReached,
	});
	if (credits != null) rows.push({
		id: "credits", label: t("settings.harness.perplexityUsage.credits"),
		value: t("settings.harness.perplexityUsage.creditsLeft", { value: formatCredits(credits, locale) }),
		note: credits < 0 ? t("settings.harness.perplexityUsage.creditsNegative")
			: included.length ? t("settings.harness.perplexityUsage.creditsAfterWeekly")
			: plan?.toLowerCase() === "max" ? t("settings.harness.perplexityUsage.creditsMax") : undefined,
		warning: credits < 0,
	});
	return rows;
}

function formatCredits(value: number, locale: string): string {
	return new Intl.NumberFormat(locale, { maximumFractionDigits: Math.abs(value) >= 100 ? 0 : 2 }).format(value);
}

function formatPercent(value: number, locale: string): string {
	return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(value / 100);
}

function formatReset(value: string | null | undefined, locale: string): string | null {
	const date = value ? new Date(value) : null;
	if (!date || Number.isNaN(date.getTime())) return null;
	return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(date);
}

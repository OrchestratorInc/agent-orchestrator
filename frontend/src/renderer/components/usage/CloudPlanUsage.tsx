/**
 * The Usage page's AO Cloud plan usage, above the Cloud token report: the
 * plan, one status banner, the rolling window and the week as rings, session
 * hours per day, how many session slots are taken, and the usage credits.
 * Plans are bought in Settings → Upgrade; every Upgrade button here opens it.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ExternalLink, Info, Loader2, X } from "@/components/app-icons";
import { cloudBillingQueryKey, useCloudBilling } from "../../hooks/useCloudBilling";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudDailyUsage } from "../../hooks/useCloudDailyUsage";
import { aoBridge } from "../../lib/bridge";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpBillingSummary, CloudCpBillingUsage, CloudCpDailySessionHours, CloudCpPlanLimits } from "../../lib/cloud-cp/types";
import {
	bannerDismissKey,
	formatHours,
	formatRelative,
	formatWeekdayTime,
	isRedBanner,
	localDay,
	meterTone,
	onPaidPlan,
	percentUsed,
	planPill,
	plansApply,
	planUsageBanner,
	runningSlots,
	windowApplies,
	type MeterTone,
	type PlanUsageBanner,
} from "../../lib/plan-usage";
import { cn } from "../../lib/utils";
import { isUnlimitedSessionTotal } from "../../../../../packages/shared/cloud/plan-limits";
import { useUiStore } from "../../stores/ui-store";
import { CreditsSection } from "../settings/CreditsSection";
import { Button } from "../ui/button";
import { UsageSkeleton } from "./UsageSkeleton";
import { ConfirmDialog } from "../ConfirmDialog";

const DISMISSED_STORAGE_KEY = "ao.cloudPlanUsage.dismissed";
const CHART_RANGES = [7, 30] as const;
const CREDIT_POLL_WINDOW_MS = 3 * 60_000;
type ChartRange = (typeof CHART_RANGES)[number];

/** Amber, outlined: upgrading is one fix among free ones. */
const CAUTION_OUTLINE = "border-caution/60 text-caution hover:bg-caution/10 dark:hover:bg-caution/10";

export function CloudPlanUsage({ now, className }: { now: Date; className?: string }) {
	const [pollUntil, setPollUntil] = useState(0);
	const billing = useCloudBilling({ refreshMs: 60_000, pollUntil });
	const summary = billing.data;
	const { t } = useTranslation();
	if (!billing.offering.selfServeBilling) return null;
	if (!summary) {
		if (billing.isError) {
			return (
				<div role="alert" className={cn("flex items-center justify-center gap-2 py-16", className)}>
					<p className="text-xs text-destructive">{t("settings.billing.loadFailed")}</p>
					<Button type="button" variant="quiet" size="sm" onClick={() => void billing.refetch()}>{t("settings.billing.retry")}</Button>
				</div>
			);
		}
		return billing.isLoading ? <UsageSkeleton view="limits" /> : null;
	}
	if (!plansApply(summary)) return null;
	return (
		<PlanUsage
			summary={summary}
			orgId={billing.orgId}
			canManage={billing.offering.canManageBilling}
			canChangeOverflow={billing.offering.org?.role === undefined || billing.offering.canManageBilling}
			onCheckoutOpened={() => setPollUntil(Date.now() + CREDIT_POLL_WINDOW_MS)}
			now={now}
			className={className}
		/>
	);
}

function PlanUsage({ summary, orgId, canManage, canChangeOverflow, onCheckoutOpened, now, className }: {
	summary: CloudCpBillingSummary;
	orgId: string;
	canManage: boolean;
	canChangeOverflow: boolean;
	onCheckoutOpened: () => void;
	now: Date;
	className?: string;
}) {
	const { t, i18n } = useTranslation();
	const locale = i18n.language;
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [range, setRange] = useState<ChartRange>(7);
	const [dismissed, dismiss] = useDismissedBanners();
	const [pending, setPending] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [confirmReset, setConfirmReset] = useState(false);
	const { usage, limits } = summary;
	const metered = Boolean(usage && limits) && onPaidPlan(summary);
	const daily = useCloudDailyUsage(orgId, range, metered);

	const banner = planUsageBanner(summary);
	const dismissKey = banner ? bannerDismissKey(orgId, banner, usage) : null;
	const shownBanner = banner && !(dismissKey && dismissed.includes(dismissKey)) ? banner : null;
	const weeklyFull = banner?.kind === "weeklyReached";
	const resetsLeft = usage ? Math.max(0, usage.manualResetsAllowed - usage.manualResetsUsed) : 0;
	// Admins may spend a manual reset any time there is usage to clear. At the weekly
	// limit the red banner offers it instead; a failed payment comes first.
	const headerReset = canManage && metered && resetsLeft > 0 && Boolean(usage && (usage.weeklyUsedMinutes > 0 || usage.windowUsedMinutes > 0))
		&& banner?.kind !== "weeklyReached" && banner?.kind !== "payment";

	const openUpgrade = () => useUiStore.getState().openGlobalSettings("billing");
	const run = async (name: string, action: () => Promise<void>) => {
		setPending(name);
		setActionError(null);
		try {
			await action();
		} catch (error) {
			setActionError(actionErrorText(error, t));
		} finally {
			setPending(null);
		}
	};
	const openPortal = () => run("portal", async () => {
		const { url } = await client.createBillingPortal(orgId);
		await aoBridge.app.openExternal(url);
	});
	const reset = () => run("reset", async () => {
		const next = await client.resetBillingUsage(orgId);
		queryClient.setQueryData([...cloudBillingQueryKey, orgId], { ...summary, ...next, plans: summary.plans });
		setConfirmReset(false);
	});
	const spinner = <Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />;

	return (
		<section aria-label={t("usage.plan.region")} className={className}>
			<div className="mb-4 flex min-h-control-md items-center gap-2">
				<span className="truncate rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground">{planPill(summary, t, locale)}</span>
				{headerReset || shownBanner === null ? (
					<div className="ms-auto flex items-center gap-2">
						{headerReset ? (
							<Button type="button" size="sm" variant="ghost" disabled={pending !== null} onClick={() => setConfirmReset(true)}>
								{t("usage.plan.resetNow", { left: resetsLeft })}
							</Button>
						) : null}
						{shownBanner === null ? (
							<Button type="button" size="sm" variant="outline" onClick={openUpgrade}>{t("settings.billing.upgrade")}</Button>
						) : null}
					</div>
				) : null}
			</div>
			{shownBanner ? (
				<Banner
					banner={shownBanner}
					tone={isRedBanner(shownBanner) ? "red" : "amber"}
					text={bannerText(shownBanner, summary, now, t, locale)}
					onDismiss={dismissKey ? () => dismiss(dismissKey) : undefined}
					t={t}
				>
					{shownBanner.kind === "payment" ? (
						canManage ? (
							<Button type="button" size="sm" variant="destructive" disabled={pending !== null} onClick={() => void openPortal()}>
								{pending === "portal" ? spinner : <ExternalLink className="size-icon-sm" aria-hidden="true" />}
								{t("settings.billing.updatePayment")}
							</Button>
						) : null
					) : shownBanner.kind === "weeklyReached" ? (
						<>
							{canManage && resetsLeft > 0 ? (
								<Button type="button" size="sm" variant="ghost" disabled={pending !== null} onClick={() => setConfirmReset(true)}>
									{t("usage.plan.resetNow", { left: resetsLeft })}
								</Button>
							) : null}
							<Button type="button" size="sm" variant="destructive" onClick={openUpgrade}>{t("settings.billing.upgrade")}</Button>
						</>
					) : shownBanner.kind === "windowReached" ? (
						<Button type="button" size="sm" variant="outline" onClick={openUpgrade}>{t("settings.billing.upgrade")}</Button>
					) : shownBanner.kind === "slotsFull" ? (
						<>
							<Button type="button" size="sm" variant="ghost" onClick={() => void navigate({ to: "/sessions" })}>{t("usage.plan.archive")}</Button>
							<Button type="button" size="sm" variant="outline" className={CAUTION_OUTLINE} onClick={openUpgrade}>{t("settings.billing.upgrade")}</Button>
						</>
					) : null}
				</Banner>
			) : null}
			{actionError && !confirmReset ? <p role="alert" className="mb-4 text-xs text-destructive">{actionError}</p> : null}
			{!metered ? <p className="text-pretty text-xs text-muted-foreground">{t("usage.plan.freeNote")}</p> : null}
			{metered && usage && limits ? (
				<>
					<div className={cn("grid grid-cols-1 gap-3", windowApplies(usage) && "sm:grid-cols-2")}>
						{windowApplies(usage) ? (
							<RingCard
								label={t("settings.billing.windowUsage", { hours: usage.windowHours })}
								used={usage.windowUsedMinutes}
								limit={usage.windowLimitMinutes}
								footer={usage.windowResetsAt
									? t("usage.plan.windowFooter", { resets: formatRelative(usage.windowResetsAt, t, now.getTime()), left: formatHours(Math.max(0, usage.windowLimitMinutes - usage.windowUsedMinutes)) })
									: t("usage.plan.windowIdle", { left: formatHours(usage.windowLimitMinutes) })}
								t={t}
							/>
						) : null}
						<RingCard
							label={t("settings.billing.weeklyUsage")}
							used={usage.weeklyUsedMinutes}
							limit={usage.weeklyLimitMinutes}
							footer={t("usage.plan.weeklyFooter", { date: usage.weeklyResetsAt ? formatWeekdayTime(usage.weeklyResetsAt, locale) : "—", left: resetsLeft })}
							t={t}
						/>
					</div>
					<div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-[1.75fr_1fr]">
						<DailyChart
							days={daily.data?.days ?? null}
							failed={daily.isError}
							range={range}
							onRange={setRange}
							budgetHours={usage.weeklyLimitMinutes / 60 / 7}
							t={t}
							locale={locale}
						/>
						<CapacityCard usage={usage} limits={limits} paused={weeklyFull} t={t} />
					</div>
					<p className="mt-3 text-pretty text-xs text-muted-foreground">{t("settings.billing.usageNote")}</p>
				</>
			) : null}
			{summary.credits?.enabled ? (
				<div className="mt-6">
					<CreditsSection orgId={orgId} summary={summary} canChangeOverflow={canChangeOverflow} onCheckoutOpened={onCheckoutOpened} />
				</div>
			) : null}
			<ConfirmDialog
				open={confirmReset}
				onOpenChange={setConfirmReset}
				title={t("settings.billing.resetConfirmTitle")}
				description={t("settings.billing.resetConfirmBody")}
				confirmLabel={t("settings.billing.resetConfirm")}
				busy={pending === "reset"}
				error={actionError}
				onConfirm={() => void reset()}
			/>
		</section>
	);
}

function Banner({ banner, tone, text, onDismiss, children, t }: {
	banner: PlanUsageBanner;
	tone: "red" | "amber";
	text: string;
	onDismiss?: () => void;
	children?: ReactNode;
	t: TFunction;
}) {
	const Icon = tone === "red" ? AlertTriangle : Info;
	return (
		<div
			role={tone === "red" ? "alert" : "status"}
			data-banner={banner.kind}
			className={cn(
				"mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-4 py-3",
				tone === "red" ? "border-destructive/40 bg-destructive/10" : "border-caution/40 bg-caution/10",
			)}
		>
			<Icon className={cn("size-icon-sm shrink-0", tone === "red" ? "text-destructive" : "text-caution")} aria-hidden="true" />
			<p className="min-w-0 flex-1 text-pretty text-control text-foreground">{text}</p>
			<div className="flex shrink-0 items-center gap-1.5">
				{children}
				{onDismiss ? (
					<Button type="button" size="icon-sm" variant="quiet" aria-label={t("usage.plan.dismiss")} onClick={onDismiss}>
						<X className="size-icon-sm" aria-hidden="true" />
					</Button>
				) : null}
			</div>
		</div>
	);
}

function bannerText(banner: PlanUsageBanner, summary: CloudCpBillingSummary, now: Date, t: TFunction, locale: string): string {
	const usage = summary.usage;
	switch (banner.kind) {
		case "payment":
			return t("usage.plan.banner.payment");
		case "weeklyReached":
			return t("usage.plan.banner.weeklyReached", { date: usage?.weeklyResetsAt ? formatWeekdayTime(usage.weeklyResetsAt, locale) : "—" });
		case "windowReached":
			return t("usage.plan.banner.windowReached", { resets: usage?.windowResetsAt ? formatRelative(usage.windowResetsAt, t, now.getTime()) : t("settings.billing.resetsNow") });
		case "slotsFull":
			return t("usage.plan.banner.slotsFull", { slots: banner.slots });
	}
}

const TONE_STROKE: Record<MeterTone, string> = {
	normal: "var(--chart-1)",
	warn: "var(--caution)",
	full: "var(--color-destructive)",
};

function RingCard({ label, used, limit, footer, t }: { label: string; used: number; limit: number; footer: string; t: TFunction }) {
	const tone = meterTone(used, limit);
	const percent = percentUsed(used, limit);
	const radius = 40;
	const circumference = 2 * Math.PI * radius;
	const fraction = limit > 0 ? Math.min(1, used / limit) : 0;
	return (
		<div data-testid="plan-ring" data-tone={tone} className={cn("rounded-lg border bg-card p-4", tone === "full" ? "border-destructive/50" : "border-border")}>
			<div className="flex items-center gap-4">
				<div
					role="meter"
					aria-label={label}
					aria-valuemin={0}
					aria-valuemax={limit}
					aria-valuenow={Math.min(used, limit)}
					className="relative size-[92px] shrink-0"
				>
					<svg viewBox="0 0 92 92" className="size-full" aria-hidden="true">
						<circle cx="46" cy="46" r={radius} fill="none" stroke="var(--color-bg-tertiary)" strokeWidth="8" />
						<circle
							cx="46" cy="46" r={radius} fill="none" stroke={TONE_STROKE[tone]} strokeWidth="8" strokeLinecap="round"
							strokeDasharray={circumference} strokeDashoffset={circumference * (1 - fraction)} transform="rotate(-90 46 46)"
							className="transition-[stroke-dashoffset] duration-(--duration-normal)"
						/>
					</svg>
					<span className="absolute inset-0 grid place-items-center text-sm font-semibold tabular-nums text-foreground">{t("usage.plan.percent", { percent })}</span>
				</div>
				<div className="min-w-0">
					<p className="text-xs text-muted-foreground">{label}</p>
					<p className="text-2xl font-semibold tabular-nums text-foreground">{t("usage.plan.hours", { used: formatHours(used), limit: formatHours(limit) })}</p>
				</div>
			</div>
			<p className="mt-3 text-xs text-muted-foreground">{footer}</p>
		</div>
	);
}

function DailyChart({ days, failed, range, onRange, budgetHours, t, locale }: {
	days: CloudCpDailySessionHours[] | null;
	failed: boolean;
	range: ChartRange;
	onRange: (range: ChartRange) => void;
	budgetHours: number;
	t: TFunction;
	locale: string;
}) {
	const values = days?.map((day) => day.sessionHours) ?? [];
	const top = Math.max(budgetHours, ...values, 1) * 1.15;
	const dense = (days?.length ?? 0) > 7;
	const budget = Math.round(budgetHours * 10) / 10;
	return (
		<div className="rounded-lg border border-border bg-card p-4">
			<div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
				<p className="text-control font-medium text-foreground">{t("usage.plan.chartTitle", { days: range })}</p>
				{budgetHours > 0 ? (
					<span className="flex items-center gap-1.5 text-xs text-muted-foreground">
						<span className="w-4 border-t border-dashed border-muted-foreground" aria-hidden="true" />
						{t("usage.plan.budget", { hours: budget })}
					</span>
				) : null}
				<div role="group" aria-label={t("usage.plan.chartRange")} className="ms-auto flex items-center gap-0.5 rounded-md bg-muted p-0.5">
					{CHART_RANGES.map((value) => (
						<Button key={value} type="button" size="sm" variant={range === value ? "secondary" : "ghost"} aria-pressed={range === value} onClick={() => onRange(value)}>
							{t("usage.plan.rangeDays", { days: value })}
						</Button>
					))}
				</div>
			</div>
			{days ? (
				<>
					<div className="relative h-36" role="img" aria-label={t("usage.plan.chartTitle", { days: range })}>
						{budgetHours > 0 ? (
							<div className="absolute inset-x-0 border-t border-dashed border-muted-foreground/70" style={{ bottom: `${(budgetHours / top) * 100}%` }} aria-hidden="true" />
						) : null}
						<div className="flex h-full items-end gap-1">
							{days.map((day, index) => {
								const today = index === days.length - 1;
								const over = budgetHours > 0 && day.sessionHours > budgetHours;
								const height = (day.sessionHours / top) * 100;
								return (
									<div key={day.date} data-testid="plan-day" data-over={over ? "true" : undefined} className="relative flex h-full min-w-0 flex-1 justify-center">
										{!dense && day.sessionHours > 0 ? (
											<span className="absolute text-caption tabular-nums text-muted-foreground" style={{ bottom: `calc(${height}% + 2px)` }}>{formatHours(day.sessionHours * 60)}</span>
										) : null}
										<div
											className={cn("absolute bottom-0 w-full max-w-8 rounded-t-sm", over ? "bg-caution" : "bg-[var(--chart-1)]", today && "opacity-55")}
											style={{ height: `${height}%` }}
										/>
									</div>
								);
							})}
						</div>
					</div>
					<div className="mt-1.5 flex gap-1">
						{days.map((day, index) => {
							const today = index === days.length - 1;
							const shown = !dense || today || (days.length - 1 - index) % 7 === 0;
							return (
								<span key={day.date} className="min-w-0 flex-1 truncate text-center text-caption text-muted-foreground">
									{shown ? (today ? t("usage.plan.today") : dayLabel(day.date, dense, locale)) : null}
								</span>
							);
						})}
					</div>
				</>
			) : failed ? (
				<p role="alert" className="py-12 text-center text-xs text-destructive">{t("usage.plan.chartFailed")}</p>
			) : (
				<div className="h-36 animate-pulse rounded-md bg-muted motion-reduce:animate-none" aria-hidden="true" />
			)}
		</div>
	);
}

function dayLabel(date: string, dense: boolean, locale: string): string {
	const day = localDay(date);
	return dense ? day.toLocaleDateString(locale, { day: "numeric", month: "short" }) : day.toLocaleDateString(locale, { weekday: "short" });
}

function CapacityCard({ usage, limits, paused, t }: { usage: CloudCpBillingUsage; limits: CloudCpPlanLimits; paused: boolean; t: TFunction }) {
	const slots = runningSlots(limits);
	const workerSlots = Math.max(0, slots - limits.orchestratorSlots);
	const running = usage.runningOrchestrators + usage.runningWorkers;
	const total = usage.activeOrchestrators + usage.activeWorkers;
	const totalUnlimited = isUnlimitedSessionTotal(limits.maxActiveSandboxes);
	const share = (count: number, of: number) => `${of > 0 ? Math.min(100, (count / of) * 100) : 0}%`;
	return (
		<div className="flex flex-col gap-5 rounded-lg border border-border bg-card p-4">
			<div>
				<div className="mb-2 flex items-baseline justify-between gap-2">
					<p className="text-control font-medium text-foreground">{t("settings.billing.runningSessions")}</p>
					<p className="text-control tabular-nums text-foreground">{t("usage.plan.count", { used: running, limit: slots })}</p>
				</div>
				<div role="meter" aria-label={t("settings.billing.runningSessions")} aria-valuemin={0} aria-valuemax={slots} aria-valuenow={Math.min(running, slots)}
					className="flex h-2 overflow-hidden rounded-full bg-[var(--color-bg-tertiary)]">
					<div className="h-full bg-[var(--chart-1)]" style={{ width: share(usage.runningOrchestrators, slots) }} />
					<div className="h-full bg-[var(--chart-2)]" style={{ width: share(usage.runningWorkers, slots) }} />
				</div>
				<p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
					<span className="size-2 rounded-full bg-[var(--chart-1)]" aria-hidden="true" />
					<span className="size-2 rounded-full bg-[var(--chart-2)]" aria-hidden="true" />
					{limits.orchestratorSlots === 0
						? t("settings.billing.runningDetailShared", { orchestrators: usage.runningOrchestrators, workers: usage.runningWorkers })
						: t("settings.billing.runningDetail", {
							orchestrators: usage.runningOrchestrators, orchestratorSlots: limits.orchestratorSlots,
							workers: usage.runningWorkers, workerSlots,
						})}
				</p>
			</div>
			<div>
				<div className="mb-2 flex items-baseline justify-between gap-2">
					<p className="text-control font-medium text-foreground">{t("settings.billing.totalSessions")}</p>
					<p className="text-control tabular-nums text-foreground">{t("usage.plan.count", { used: total, limit: totalUnlimited ? t("usage.plan.unlimited") : limits.maxActiveSandboxes })}</p>
				</div>
				{totalUnlimited ? null : (
					<div role="meter" aria-label={t("settings.billing.totalSessions")} aria-valuemin={0} aria-valuemax={limits.maxActiveSandboxes} aria-valuenow={Math.min(total, limits.maxActiveSandboxes)}
						className="mb-2 h-2 overflow-hidden rounded-full bg-[var(--color-bg-tertiary)]">
						<div className={cn("h-full", paused ? "bg-muted-foreground/40" : "bg-[var(--chart-1)]")} style={{ width: share(total, limits.maxActiveSandboxes) }} />
					</div>
				)}
				<p className="text-xs text-muted-foreground">
					{paused
						? t("usage.plan.totalPaused", { paused: Math.max(0, total - running) })
						: totalUnlimited ? t("usage.plan.totalDetailUnlimited") : t("usage.plan.totalDetail", { free: Math.max(0, limits.maxActiveSandboxes - total) })}
				</p>
			</div>
		</div>
	);
}

/** Amber banners dismissed in this install, by bannerDismissKey. */
function useDismissedBanners(): [string[], (key: string) => void] {
	const [dismissed, setDismissed] = useState<string[]>(() => {
		try {
			const stored = JSON.parse(window.localStorage.getItem(DISMISSED_STORAGE_KEY) ?? "[]");
			return Array.isArray(stored) ? stored.filter((key): key is string => typeof key === "string") : [];
		} catch {
			return [];
		}
	});
	const dismiss = (key: string) => {
		setDismissed((current) => {
			// Keys carry their reset time, so old ones never match again: keep only the latest few.
			const next = [...current.filter((value) => value !== key), key].slice(-20);
			try {
				window.localStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(next));
			} catch {
				// Storage full or unavailable: it stays dismissed until the page reloads.
			}
			return next;
		});
	};
	return [dismissed, dismiss];
}

function actionErrorText(error: unknown, t: TFunction): string {
	if (error instanceof CloudCpError) {
		if (error.status === 403) return t("settings.billing.adminOnly");
		if (error.code === "NO_RESETS_LEFT") return t("settings.billing.noResetsLeft");
	}
	return t("settings.billing.actionFailed");
}

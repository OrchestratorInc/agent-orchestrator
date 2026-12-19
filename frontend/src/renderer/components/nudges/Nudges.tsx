/**
 * The in-app nudges' surfaces (lib/nudges): the near-limit strip on a Cloud
 * chat's composer, the upgrade row on the Usage page and on Settings > Plans,
 * the Try Cloud line on New chat, and the quiet-cloud row on Home. Each draws
 * nothing unless its nudge applies and may show, so mounting one changes
 * nothing for anyone else (local sessions included).
 */

import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { AlertTriangle, CircleArrowUp, Clock, Cloud, Gauge } from "@/components/app-icons";
import { refreshCloudSessionLifecycle, useCloudProjectsQuery } from "../../hooks/useWorkspaceQuery";
import { useCloudSession } from "../../lib/cloud-session";
import { noteSignInSource } from "../../lib/cloud-telemetry";
import { openCloudUpgrade } from "../../lib/cloud-upgrade";
import { formatNudgeDay, formatNudgeLeft, formatNudgeReset, nudgePlanName } from "../../lib/nudges/format";
import {
	useNearLimitNudge,
	useNudgeTipsEnabled,
	usePlanPausedNudge,
	useReengageNudge,
	useReportNudgeShown,
	useTryCloudNudge,
	useUpgradeNudge,
	type ShownNudge,
} from "../../lib/nudges/hooks";
import { canContinueOnCredits, nextPlan, planGain, type NearLimitNudge, type ReengageNudge, type UpgradeNudge } from "../../lib/nudges/rules";
import type { NudgeSurface } from "../../lib/nudges/telemetry";
import { planPauseFromRefusal, type CloudPlanPause } from "../../lib/cloud-plan-pause";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { SettingsRow } from "../settings/SettingsRow";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { Switch } from "../ui/switch";
import { cloudBillingQueryKey, useCloudBilling } from "../../hooks/useCloudBilling";
import { useCloudCp } from "../../hooks/useCloudCp";
import type { CloudCpBillingSummary } from "../../lib/cloud-cp/types";

function Dismiss({ onClick, label }: { onClick: () => void; label: string }) {
	return <CloseButton size="icon-xs" aria-label={label} title={label} className="-my-1" onClick={onClick} />;
}

type BandTone = "info" | "warn" | "full";

/** A strip on top of the chat box, in the composer's notice slot (as ComposerErrorNotice). */
export function NudgeComposerBand({ tone, icon, title, message, actions, onDismiss, dismissLabel }: {
	tone: BandTone;
	icon: ReactNode;
	title?: string;
	message: ReactNode;
	actions?: ReactNode;
	onDismiss?: () => void;
	dismissLabel?: string;
}) {
	return (
		<div
			role={tone === "full" ? "alert" : "status"}
			data-composer-notice
			data-nudge={tone}
			data-testid="nudge-composer-band"
			className={cn(
				"flex min-w-0 items-start gap-2 rounded-t-(--radius-chat-composer) border-b px-3 py-2 text-xs",
				tone === "info" && "border-border bg-(--color-bg-secondary)",
				tone === "warn" && "border-[color-mix(in_srgb,var(--color-status-in-review)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-status-in-review)_10%,transparent)]",
				tone === "full" && "border-destructive/30 bg-destructive/10",
			)}
		>
			<span
				aria-hidden="true"
				className={cn(
					"mt-0.5 shrink-0 [&_svg]:size-icon-sm",
					tone === "info" && "text-muted-foreground",
					tone === "warn" && "text-(--color-status-in-review)",
					tone === "full" && "text-destructive",
				)}
			>
				{icon}
			</span>
			<div className="min-w-0 flex-1">
				{title ? <p className="font-medium text-foreground">{title}</p> : null}
				<p className={cn("break-words", title ? "text-muted-foreground" : "text-foreground")}>{message}</p>
				{actions ? <div className="mt-1.5 flex flex-wrap items-center gap-2">{actions}</div> : null}
			</div>
			{onDismiss ? <Dismiss onClick={onDismiss} label={dismissLabel ?? ""} /> : null}
		</div>
	);
}

/** One filled row with no outline (the settings-card recipe), for a page-level nudge. */
export function NudgeRow({ icon, title, detail, actions, onDismiss, dismissLabel, testId }: {
	icon: ReactNode;
	title: string;
	detail?: string;
	actions?: ReactNode;
	onDismiss?: () => void;
	dismissLabel?: string;
	testId?: string;
}) {
	return (
		<div role="status" data-testid={testId} className="flex min-w-0 items-center gap-3 rounded-lg bg-(--color-bg-secondary) px-4 py-2.5">
			<span aria-hidden="true" className="shrink-0 text-muted-foreground [&_svg]:size-icon-md">{icon}</span>
			<div className="min-w-0 flex-1">
				<p className="text-control font-medium text-foreground">{title}</p>
				{detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
			</div>
			{actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
			{onDismiss ? <Dismiss onClick={onDismiss} label={dismissLabel ?? ""} /> : null}
		</div>
	);
}

/** The near-limit copy, shared by the chat strip and the Usage page row. */
function useNearLimitCopy(nudge: NearLimitNudge) {
	const { t, i18n } = useTranslation();
	const billing = useCloudBilling();
	const when = formatNudgeReset(nudge.resetsAt, i18n.language);
	const hours = nudge.windowHours;
	const left = formatNudgeLeft(nudge.leftMinutes, t);
	if (nudge.level === "warn") {
		return {
			title: undefined,
			message: nudge.scope === "window"
				? t(when ? "nudges.nearLimit.warn.window" : "nudges.nearLimit.warn.windowNoReset", { percent: nudge.percent, hours, when })
				: t(when ? "nudges.nearLimit.warn.week" : "nudges.nearLimit.warn.weekNoReset", { percent: nudge.percent, when }),
		};
	}
	if (nudge.level === "urgent") {
		// The week is the longer wait: say what the next plan adds.
		const next = nudge.scope === "week" && billing.data ? nextPlan(billing.data) : undefined;
		const factor = next && billing.data ? planGain(billing.data, next).hoursFactor : undefined;
		const gain = next && factor ? ` ${t("nudges.upgrade.benefitHours", { plan: nudgePlanName(next.name), factor })}` : "";
		return {
			title: nudge.scope === "window"
				? t("nudges.nearLimit.urgent.window", { percent: nudge.percent, hours })
				: t("nudges.nearLimit.urgent.week", { percent: nudge.percent }),
			message: nudge.scope === "window"
				? t(when ? "nudges.nearLimit.urgentBody.window" : "nudges.nearLimit.urgentBody.windowNoReset", { left, when })
				: t(when ? "nudges.nearLimit.urgentBody.week" : "nudges.nearLimit.urgentBody.weekNoReset", { left, when }) + gain,
		};
	}
	return {
		title: nudge.scope === "window" ? t("nudges.nearLimit.full.window", { hours }) : t("nudges.nearLimit.full.week"),
		message: when ? t("nudges.nearLimit.fullBody", { when }) : t("nudges.nearLimit.fullBodyNoReset"),
	};
}

/**
 * Continue on credits for a usage-limit nudge, when the account can
 * (canContinueOnCredits): turns running on credits past the plan's limits
 * on, so its sessions keep running and new ones start on credits. Null when
 * it does not apply.
 */
function useContinueOnCredits(shown: ShownNudge<NearLimitNudge>) {
	const { t } = useTranslation();
	const billing = useCloudBilling();
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	if (shown.nudge.level !== "full" || !canContinueOnCredits(billing.data) || !billing.orgId) return null;
	const orgId = billing.orgId;
	return {
		pending,
		error: failed ? t("nudges.continueOnCreditsFailed") : null,
		run: async () => {
			shown.act("continue_on_credits");
			setPending(true);
			setFailed(false);
			try {
				await client.setCreditOverflow(orgId, true);
				queryClient.setQueryData<CloudCpBillingSummary>([...cloudBillingQueryKey, orgId], (current) =>
					current?.credits ? { ...current, credits: { ...current.credits, overflowEnabled: true } } : current);
				void queryClient.invalidateQueries({ queryKey: cloudBillingQueryKey });
			} catch {
				setFailed(true);
			} finally {
				setPending(false);
			}
		},
	};
}

function NearLimitActions({ shown }: { shown: ShownNudge<NearLimitNudge> }) {
	const { t } = useTranslation();
	const { nudge } = shown;
	const credits = useContinueOnCredits(shown);
	const navigate = useNavigate();
	// See usage opens Usage on Cloud > AO Cloud (the plan's hours), not Plans: Upgrade is its own button.
	const seeUsage = () => {
		shown.act("see_usage");
		void navigate({ to: "/usage", search: { scope: "cloud", view: "aoCloud" } });
	};
	if (nudge.level === "warn") {
		return <Button type="button" size="xs" variant="link" className="h-auto p-0 text-xs" onClick={seeUsage}>{t("nudges.seeUsage")}</Button>;
	}
	return (
		<>
			{credits ? (
				<Button type="button" size="xs" variant="primary" disabled={credits.pending} onClick={() => void credits.run()}>
					{t("nudges.continueOnCredits")}
				</Button>
			) : null}
			<Button
				type="button"
				size="xs"
				variant={nudge.level === "full" && !credits ? "primary" : "secondary"}
				onClick={() => {
					shown.act("upgrade");
					openCloudUpgrade("nudge");
				}}
			>
				{t("nudges.upgradePlan")}
			</Button>
			{/* An underlined link, as on the 75% strip: muted text at rest would read as plain text. */}
			<Button type="button" size="xs" variant="link" className="h-auto p-0 text-xs" onClick={seeUsage}>{t("nudges.seeUsage")}</Button>
			{credits?.error ? <span role="alert" className="text-destructive">{credits.error}</span> : null}
		</>
	);
}

function NearLimitBand({ shown }: { shown: ShownNudge<NearLimitNudge> }) {
	const { t } = useTranslation();
	const copy = useNearLimitCopy(shown.nudge);
	useReportNudgeShown(shown);
	const level = shown.nudge.level;
	return (
		<NudgeComposerBand
			tone={level === "warn" ? "info" : level === "urgent" ? "warn" : "full"}
			icon={level === "warn" ? <Gauge /> : level === "urgent" ? <AlertTriangle /> : <Clock />}
			title={copy.title}
			message={copy.message}
			actions={<NearLimitActions shown={shown} />}
			onDismiss={shown.dismiss}
			dismissLabel={t("nudges.dismiss")}
		/>
	);
}

/**
 * "Stop auto-resume" on a session the plan's limit paused with its work cut
 * off: the control plane resumes that work once the plan admits it again,
 * unless the person turns it off here (and back on). It is this session's own
 * setting, so stopping it never holds a teammate's session. Null when the
 * control plane does not say (the session was idle, or an older control plane).
 * Its state is one session's: PlanPausedBand is keyed by the session.
 */
function useAutoResumeToggle(shown: ShownNudge<NearLimitNudge>, pause: CloudPlanPause, orgId: string | undefined, sessionId: string | undefined) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	// The control plane's answer, until the session's next read says the same.
	const [answered, setAnswered] = useState<{ from: boolean | undefined; to: boolean } | null>(null);
	if (typeof pause.autoResume !== "boolean" || !orgId || !sessionId) return null;
	const on = answered && answered.from === pause.autoResume ? answered.to : pause.autoResume;
	return {
		on,
		pending,
		error: failed ? t("nudges.planPaused.autoResumeFailed") : null,
		run: async () => {
			shown.act(on ? "stop_auto_resume" : "resume_automatically");
			setPending(true);
			setFailed(false);
			try {
				const result = await client.setSessionPausedAutoResume(orgId, sessionId, !on);
				setAnswered({ from: pause.autoResume, to: result.autoResume });
			} catch (error) {
				// Resumed meanwhile (409 SESSION_NOT_PLAN_PAUSED): the session's
				// next read drops this strip, so it is not a failure to retry.
				if ((error as { code?: string } | null)?.code !== "SESSION_NOT_PLAN_PAUSED") setFailed(true);
			} finally {
				setPending(false);
				void refreshCloudSessionLifecycle(queryClient);
			}
		},
	};
}

/**
 * Resume now, on a plan-paused session whose work does not resume on its own:
 * auto-resume stopped, or a session paused while idle (nothing to resume, so
 * the control plane's pass leaves it). The control plane keeps either paused
 * for the plan after the window or week resets (its record goes only with a
 * wake), so this is how the person resumes it. A wake the plan still refuses
 * says so.
 */
function useResumeNow(orgId: string | undefined, sessionId: string | undefined, autoResume: boolean | undefined) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	if (autoResume === true || !orgId || !sessionId) return null;
	return {
		pending,
		error,
		run: async () => {
			setPending(true);
			setError(null);
			try {
				await client.resumeSession(orgId, sessionId);
			} catch (caught) {
				setError(planPauseFromRefusal(caught as { code?: string; retryAfterMs?: number })
					? t("nudges.planPaused.stillAtLimit")
					: t("nudges.planPaused.resumeFailed"));
			} finally {
				setPending(false);
				void refreshCloudSessionLifecycle(queryClient);
			}
		},
	};
}

function planPausedMessage(autoResume: boolean | undefined, when: string, t: TFunction): string {
	if (autoResume === true) return when ? t("nudges.planPaused.autoResume", { when }) : t("nudges.planPaused.autoResumeNoReset");
	if (autoResume === false) return when ? t("nudges.planPaused.manual", { when }) : t("nudges.planPaused.manualNoReset");
	return when ? t("nudges.nearLimit.fullBody", { when }) : t("nudges.nearLimit.fullBodyNoReset");
}

/**
 * The limit-reached strip for a session the control plane paused for the
 * plan's usage window or week: the full window's nudge (its title, reset
 * time and offers) and, when the session's work resumes on its own once the
 * plan admits it, "Stop auto-resume" (and "Resume automatically" and
 * "Resume now" after).
 */
function PlanPausedBand({ shown, offers, pause, orgId, sessionId }: {
	shown: ShownNudge<NearLimitNudge>;
	offers: boolean;
	pause: CloudPlanPause;
	orgId?: string;
	sessionId?: string;
}) {
	const { t, i18n } = useTranslation();
	useReportNudgeShown(shown);
	const toggle = useAutoResumeToggle(shown, pause, orgId, sessionId);
	const resume = useResumeNow(orgId, sessionId, toggle?.on);
	const when = formatNudgeReset(pause.resetsAt, i18n.language);
	const hours = shown.nudge.windowHours;
	return (
		<NudgeComposerBand
			tone="full"
			icon={<Clock />}
			title={pause.scope === "week"
				? t("nudges.nearLimit.full.week")
				// The window's length comes from the billing read: absent (another
				// org's chat, or not read yet), the title does not guess one.
				: hours ? t("nudges.nearLimit.full.window", { hours }) : t("nudges.planPaused.windowTitle")}
			message={planPausedMessage(toggle?.on, when, t)}
			actions={offers || toggle || resume ? (
				<>
					{offers ? <NearLimitActions shown={shown} /> : null}
					{toggle ? (
						<Button type="button" size="xs" variant="secondary" disabled={toggle.pending} onClick={() => void toggle.run()}>
							{toggle.on ? t("nudges.planPaused.stopAutoResume") : t("nudges.planPaused.resumeAutomatically")}
						</Button>
					) : null}
					{resume ? (
						<Button type="button" size="xs" variant="secondary" disabled={resume.pending} onClick={() => void resume.run()}>
							{t("nudges.planPaused.resumeNow")}
						</Button>
					) : null}
					{toggle?.error ? <span role="alert" className="text-destructive">{toggle.error}</span> : null}
					{resume?.error ? <span role="alert" className="text-destructive">{resume.error}</span> : null}
				</>
			) : undefined}
		/>
	);
}

/**
 * The plan's usage warning on a Cloud chat's composer: 75% and 90% of the
 * usage window or week, and the limit reached with when it resets. A guest
 * in a shared session (the owner's plan) sees none, and neither does a chat
 * of another org than the selected one (orgId), whose usage is not read here.
 * A session the plan's limit paused (planPause) shows the limit reached from
 * what the session says, with its auto-resume, in place of the warning.
 */
export function CloudChatNudge({ shared, orgId, sessionId, planPause }: {
	shared: boolean;
	orgId?: string;
	sessionId?: string;
	planPause?: CloudPlanPause;
}) {
	const paused = usePlanPausedNudge("chat", planPause, { shared, orgId });
	const shown = useNearLimitNudge("chat", { shared, orgId });
	if (paused && planPause) {
		// Keyed by the session: switching chats remounts it, so one session's
		// answer, error or late reply never shows on another's strip.
		return <PlanPausedBand key={sessionId ?? ""} shown={paused.shown} offers={paused.offers} pause={planPause} orgId={orgId} sessionId={sessionId} />;
	}
	return shown ? <NearLimitBand shown={shown} /> : null;
}

function upgradeTitle(nudge: UpgradeNudge, t: TFunction): string {
	const plan = nudgePlanName(nudge.plan);
	return nudge.windowDays === 7
		? t("nudges.upgrade.titleWeek", { count: nudge.limitDays, plan })
		: t("nudges.upgrade.titleDays", { count: nudge.limitDays, plan, days: nudge.windowDays });
}

function upgradeDetail(nudge: UpgradeNudge, t: TFunction): string {
	const plan = nudgePlanName(nudge.next.name);
	if (nudge.hoursFactor && nudge.agents) return t("nudges.upgrade.benefitHoursAgents", { plan, factor: nudge.hoursFactor, agents: nudge.agents });
	if (nudge.hoursFactor) return t("nudges.upgrade.benefitHours", { plan, factor: nudge.hoursFactor });
	if (nudge.agents) return t("nudges.upgrade.benefitAgents", { plan, agents: nudge.agents });
	return t("nudges.upgrade.benefitPlain", { plan });
}

function UpgradeRow({ shown, withAction }: { shown: ShownNudge<UpgradeNudge>; withAction: boolean }) {
	const { t } = useTranslation();
	useReportNudgeShown(shown);
	return (
		<NudgeRow
			testId="nudge-upgrade-row"
			icon={<CircleArrowUp />}
			title={upgradeTitle(shown.nudge, t)}
			detail={upgradeDetail(shown.nudge, t)}
			actions={withAction ? (
				<Button
					type="button"
					size="sm"
					variant="primary"
					onClick={() => {
						shown.act("upgrade");
						openCloudUpgrade("nudge");
					}}
				>
					{t("nudges.upgrade.action", { plan: nudgePlanName(shown.nudge.next.name) })}
				</Button>
			) : undefined}
			onDismiss={shown.dismiss}
			dismissLabel={t("nudges.dismiss")}
		/>
	);
}

function NearLimitRow({ shown }: { shown: ShownNudge<NearLimitNudge> }) {
	const { t } = useTranslation();
	const copy = useNearLimitCopy(shown.nudge);
	const credits = useContinueOnCredits(shown);
	useReportNudgeShown(shown);
	return (
		<NudgeRow
			testId="nudge-near-limit-row"
			icon={shown.nudge.level === "full" ? <Clock /> : <AlertTriangle />}
			title={copy.title ?? copy.message}
			detail={credits?.error ?? (copy.title ? copy.message : undefined)}
			actions={(
				<>
					{credits ? (
						<Button type="button" size="sm" variant="primary" disabled={credits.pending} onClick={() => void credits.run()}>
							{t("nudges.continueOnCredits")}
						</Button>
					) : null}
					<Button
						type="button"
						size="sm"
						variant={credits ? "secondary" : "primary"}
						onClick={() => {
							shown.act("upgrade");
							openCloudUpgrade("nudge");
						}}
					>
						{t("nudges.upgradePlan")}
					</Button>
				</>
			)}
			onDismiss={shown.dismiss}
			dismissLabel={t("nudges.dismiss")}
		/>
	);
}

/**
 * The top of the Usage page: the next plan when the org keeps reaching its
 * limits, else the plan's usage once it is at urgentPct or full.
 */
export function UsageNudge({ className }: { className?: string }) {
	const upgrade = useUpgradeNudge("usage");
	const nearLimit = useNearLimitNudge("usage", { minLevel: "urgent" });
	if (upgrade) return <div className={className}><UpgradeRow shown={upgrade} withAction /></div>;
	if (nearLimit) return <div className={className}><NearLimitRow shown={nearLimit} /></div>;
	return null;
}

/** Settings > Plans: why the next plan is suggested, above the plans (its card is marked Recommended). */
export function SettingsUpgradeNudge({ shown }: { shown: ShownNudge<UpgradeNudge> | null }) {
	return shown ? <UpgradeRow shown={shown} withAction={false} /> : null;
}

export { useUpgradeNudge };

/**
 * One quiet line at the bottom of New chat for someone who only works
 * locally: Try Cloud opens Add Project on its Cloud step, where signing in
 * and the first Cloud project are part of the flow.
 */
export function TryCloudNudge({ hidden }: { hidden?: boolean }) {
	const { t } = useTranslation();
	const shown = useTryCloudNudge();
	const { status } = useCloudSession();
	const visible = hidden ? null : shown;
	useReportNudgeShown(visible);
	if (!visible) return null;
	return (
		<div role="status" data-testid="nudge-try-cloud" className="pointer-events-auto mx-auto flex w-fit max-w-2xl items-center gap-2 rounded-lg px-3 py-1.5 text-xs text-muted-foreground">
			<Cloud aria-hidden="true" className="size-icon-sm shrink-0" />
			<span>{t("nudges.tryCloud.text")}</span>
			<Button
				type="button"
				size="xs"
				variant="link"
				className="h-auto p-0 text-xs"
				onClick={() => {
					visible.act(status === "authenticated" ? "try_cloud" : "sign_in");
					if (status !== "authenticated") noteSignInSource("nudge");
					useUiStore.getState().requestCreateCloudProject();
				}}
			>
				{t("nudges.tryCloud.action")}
			</Button>
			{visible.dismiss ? <Dismiss onClick={visible.dismiss} label={t("nudges.dontShowAgain")} /> : null}
		</div>
	);
}

function reengageCopy(nudge: ReengageNudge, t: TFunction, locale: string): { title: string; detail: string } {
	const plan = nudgePlanName(nudge.plan);
	const title = nudge.idleDays === undefined ? t("nudges.reengage.titleNever") : t("nudges.reengage.title", { count: nudge.idleDays });
	const date = formatNudgeDay(nudge.renewsAt, locale);
	const hours = nudge.weeklyHours ? Math.round(nudge.weeklyHours * 10) / 10 : undefined;
	const detail = hours
		? date ? t("nudges.reengage.body", { plan, hours, date }) : t("nudges.reengage.bodyNoDate", { plan, hours })
		: t("nudges.reengage.bodyPlain", { plan });
	return { title, detail };
}

/** On Home, under the actions: a paying org whose cloud went quiet. */
export function ReengageNudge() {
	const { t, i18n } = useTranslation();
	const shown = useReengageNudge();
	// The org's own Cloud projects (never one shared from another org), read before
	// choosing between a new task in one and creating the first.
	const cloudProjects = useCloudProjectsQuery({ enabled: shown !== null });
	useReportNudgeShown(shown);
	if (!shown) return null;
	const copy = reengageCopy(shown.nudge, t, i18n.language);
	const start = () => {
		if (!cloudProjects.isSuccess) return;
		shown.act("start_task");
		const project = cloudProjects.data.find((candidate) => !candidate.standaloneAgent);
		if (project) useUiStore.getState().requestNewTask(project.id);
		else useUiStore.getState().requestCreateCloudProject();
	};
	return (
		<NudgeRow
			testId="nudge-reengage-row"
			icon={<Cloud />}
			title={copy.title}
			detail={copy.detail}
			actions={<Button type="button" size="sm" variant="secondary" disabled={!cloudProjects.isSuccess} onClick={start}>{t("nudges.reengage.action")}</Button>}
			onDismiss={shown.dismiss}
			dismissLabel={t("nudges.dismiss")}
		/>
	);
}

/** Settings > General > Cloud: the person's switch for the promotional nudges. */
export function NudgeTipsSettingRow() {
	const { t } = useTranslation();
	const [enabled, setEnabled] = useNudgeTipsEnabled();
	const label = t("nudges.settings.label");
	return (
		<SettingsRow label={label} description={t("nudges.settings.description")}>
			<Switch aria-label={label} checked={enabled} onCheckedChange={setEnabled} data-testid="nudge-tips-switch" />
		</SettingsRow>
	);
}

export type { NudgeSurface };

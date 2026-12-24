import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Gauge, Play } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import type { ConversationUsageLimit } from "../../types/conversation";
import { Button } from "../ui/button";

export interface UsageLimitNoticeProps {
	usageLimit: ConversationUsageLimit;
	onResume?: () => void;
	onAutoResumeChange?: (enabled: boolean) => void;
	pending?: boolean;
	/** Prevents starting work; cancellation only waits for an in-flight request. */
	disabled?: boolean;
	error?: string;
	/** Another way forward, said before the controls. Left out once a resume is scheduled: the user chose to wait. */
	hint?: ReactNode;
	className?: string;
}

export function UsageLimitMarker() {
	const { t } = useTranslation();
	return (
		<div data-testid="usage-limit-marker" className="flex min-w-0 items-center gap-2.5 py-1">
			<Gauge aria-hidden="true" className="size-icon-md shrink-0 text-warning" />
			<strong className="text-balance text-xs font-medium text-foreground">{t("chat.usageLimit.title")}</strong>
		</div>
	);
}

/** When a usage limit resets, and that time as the chat says it until it passes. The timer updates presentation only. */
export function useUsageLimitReset(resetsAt: string | undefined) {
	const { i18n } = useTranslation();
	const [now, setNow] = useState(Date.now);
	const parsedReset = resetsAt ? Date.parse(resetsAt) : NaN;
	const resetAt = Number.isFinite(parsedReset) ? parsedReset : undefined;
	const ready = resetAt === undefined || now >= resetAt;
	const resetTime = resetAt === undefined || ready ? null : new Intl.DateTimeFormat(i18n.language,
		resetAt - now < 86_400_000 ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" }).format(resetAt);

	useEffect(() => {
		if (resetAt === undefined || ready) return;
		const update = () => setNow(Date.now());
		const timer = window.setTimeout(update, Math.min(resetAt - Date.now(), 2_147_483_647));
		window.addEventListener("focus", update);
		document.addEventListener("visibilitychange", update);
		return () => {
			window.clearTimeout(timer);
			window.removeEventListener("focus", update);
			document.removeEventListener("visibilitychange", update);
		};
	}, [resetAt, ready, now]);
	return { resetAt, ready, resetTime };
}

/** The timer updates presentation only; the daemon owns automatic resumption. */
export function UsageLimitNotice({
	usageLimit,
	onResume,
	onAutoResumeChange,
	pending = false,
	disabled = false,
	error,
	hint,
	className,
}: UsageLimitNoticeProps) {
	const { t } = useTranslation();
	const { resetAt, ready, resetTime } = useUsageLimitReset(usageLimit.resetsAt);
	const actionError = error ?? usageLimit.resumeError;
	const scheduled = usageLimit.autoResume;
	const showResume = onResume && resetAt === undefined && !scheduled;
	const showAutoResume = onAutoResumeChange && (scheduled || (resetAt !== undefined && !ready));

	if (!showResume && !showAutoResume && !actionError) return null;
	return (
		<div
			data-testid="usage-limit-notice"
			aria-busy={pending || undefined}
			className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1", className)}
		>
			{scheduled ? null : hint}
			{scheduled ? (
				<span role="status" className="text-pretty text-xs text-muted-foreground">
					{ready ? t("chat.usageLimit.waiting") : resetTime ? t("chat.usageLimit.scheduledAt", { time: resetTime }) : t("chat.usageLimit.scheduled")}
				</span>
			) : showAutoResume && resetTime ? (
				<span className="text-pretty text-xs text-muted-foreground">{t("chat.usageLimit.resetsAt", { time: resetTime })}</span>
			) : null}
			{showResume ? (
				<Button
					loading={pending} loadingLabel={t("settings.harness.working")}
					type="button" size="sm" variant="primary" onClick={onResume}
					disabled={disabled}
				>
					<Play aria-hidden="true" className="size-icon-sm" />
					{t("chat.usageLimit.resume")}
				</Button>
			) : null}
			{showAutoResume ? (
				<Button
					type="button" size="sm" variant={scheduled ? "ghost" : "secondary"}
					onClick={() => onAutoResumeChange?.(!usageLimit.autoResume)}
					disabled={pending || (!scheduled && disabled)}
				>
					{t(usageLimit.autoResume ? "chat.usageLimit.cancelAutoResume" : "chat.usageLimit.autoResume")}
				</Button>
			) : null}
			{actionError ? <p role="alert" className="basis-full whitespace-pre-wrap wrap-anywhere text-pretty text-xs text-destructive">{actionError}</p> : null}
		</div>
	);
}

/**
 * A new orchestrator whose greeting turn could not run still opens its chat:
 * the hello its note quotes, then, at a usage limit, why it waits and until when.
 */
export function OrchestratorGreetingFallback({ hello, usageLimit, canSwitchAgent }: {
	hello?: string;
	usageLimit?: ConversationUsageLimit;
	canSwitchAgent: boolean;
}) {
	const { t } = useTranslation();
	const { ready, resetTime } = useUsageLimitReset(usageLimit?.resetsAt);
	const wait = !usageLimit ? null
		: usageLimit.autoResume ? (resetTime ? t("chat.greetingLimit.startsAt", { time: resetTime }) : t("chat.greetingLimit.startsSoon"))
		: resetTime ? t("chat.greetingLimit.resetsAt", { time: resetTime })
		: ready && usageLimit.resetsAt ? t("chat.greetingLimit.reset")
		: t("chat.greetingLimit.later");
	return (
		<div data-testid="orchestrator-greeting-fallback" className="flex min-w-0 flex-col gap-2">
			{hello ? <div className="whitespace-pre-wrap wrap-anywhere text-pretty text-sm leading-relaxed text-foreground">{hello}</div> : null}
			{wait ? (
				<div role="status" className="flex min-w-0 flex-col gap-1">
					<UsageLimitMarker />
					<p className="text-pretty text-sm leading-relaxed text-foreground">{wait}</p>
					{canSwitchAgent ? <p className="text-pretty text-xs text-muted-foreground">{t("chat.greetingLimit.switch")}</p> : null}
				</div>
			) : null}
		</div>
	);
}

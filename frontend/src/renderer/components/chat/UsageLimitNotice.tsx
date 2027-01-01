import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Gauge, Play } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import type { ConversationUsageLimit } from "../../types/conversation";
import { Button } from "../ui/button";

/** How long the daemon may take to look up a reset time the provider left out. */
const RESET_LOOKUP_MS = 10_000;

export interface UsageLimitNoticeProps {
	usageLimit: ConversationUsageLimit;
	/** When the turn hit the limit. Resume waits for the reset lookup that follows. */
	limitedAt?: string;
	onResume?: () => void;
	/** The picked agent or model Resume carries on with now. The limited one's reset does not matter to it, so Resume is all that is offered. */
	resumeOn?: string;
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

/** The timer updates presentation only; the daemon owns automatic resumption. */
export function UsageLimitNotice({
	usageLimit,
	limitedAt,
	onResume,
	resumeOn,
	onAutoResumeChange,
	pending = false,
	disabled = false,
	error,
	hint,
	className,
}: UsageLimitNoticeProps) {
	const { t, i18n } = useTranslation();
	const [now, setNow] = useState(Date.now);
	const parsedReset = usageLimit.resetsAt ? Date.parse(usageLimit.resetsAt) : NaN;
	const resetAt = Number.isFinite(parsedReset) ? parsedReset : undefined;
	const ready = resetAt === undefined || now >= resetAt;
	const lookupEndsAt = (limitedAt ? Date.parse(limitedAt) || 0 : 0) + RESET_LOOKUP_MS;
	const changesAt = resetAt ?? lookupEndsAt;
	const actionError = error ?? usageLimit.resumeError;
	const picked = Boolean(onResume && resumeOn);
	const scheduled = usageLimit.autoResume && !picked;
	const showResume = onResume && (picked || (resetAt === undefined && !scheduled && now >= lookupEndsAt));
	const showAutoResume = onAutoResumeChange && !picked && (scheduled || (resetAt !== undefined && !ready));
	const resetTime = resetAt === undefined || ready ? null : new Intl.DateTimeFormat(i18n.language,
		resetAt - now < 86_400_000 ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" }).format(resetAt);

	useEffect(() => {
		if (now >= changesAt) return;
		const update = () => setNow(Date.now());
		const timer = window.setTimeout(update, Math.min(changesAt - Date.now(), 2_147_483_647));
		window.addEventListener("focus", update);
		document.addEventListener("visibilitychange", update);
		return () => {
			window.clearTimeout(timer);
			window.removeEventListener("focus", update);
			document.removeEventListener("visibilitychange", update);
		};
	}, [changesAt, now]);

	if (!showResume && !showAutoResume && !actionError) return null;
	return (
		<div
			data-testid="usage-limit-notice"
			aria-busy={pending || undefined}
			className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1", className)}
		>
			{showAutoResume && !scheduled ? hint : null}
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
					{resumeOn ? t("chat.usageLimit.resumeOn", { name: resumeOn }) : t("chat.usageLimit.resume")}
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

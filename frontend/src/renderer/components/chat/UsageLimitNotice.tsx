import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Gauge, Play } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import type { ConversationUsageLimit } from "../../types/conversation";
import { Button } from "../ui/button";
import { WorkingSweep } from "./WorkingSweep";

/** How long the daemon may take to look up a reset time the provider left out. */
const RESET_LOOKUP_MS = 10_000;

export interface UsageLimitNoticeProps {
	usageLimit: ConversationUsageLimit;
	/** When the turn hit the limit. Resume waits for the reset lookup that follows. */
	limitedAt?: string;
	onResume?: () => void;
	/** The agent or model to resume on immediately. Picking it leaves an armed retry in place. */
	resumeOn?: string;
	onAutoResumeChange?: (enabled: boolean) => void;
	pending?: boolean;
	/** Prevents starting work; cancellation only waits for an in-flight request. */
	disabled?: boolean;
	/** A settings write only blocks immediate dispatch. The timer belongs to the held turn. */
	resumeDisabled?: boolean;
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

/** Floats the row at the right above the composer and tells the chat how much of its corner the row covers. */
export function UsageLimitRow({ children }: { children: ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const row = ref.current;
		const placement = row?.closest<HTMLElement>("[data-composer-placement]");
		const scroller = placement?.querySelector<HTMLElement>(".chat-scroll-viewport");
		if (!row || !placement || !scroller) return;
		const clear = () => {
			placement.removeAttribute("data-limit-row");
			placement.style.removeProperty("--limit-row-width");
			placement.style.removeProperty("--limit-row-height");
		};
		const measure = () => {
			const box = row.getBoundingClientRect();
			const view = scroller.getBoundingClientRect();
			const width = Math.ceil(view.right - box.left);
			const height = Math.ceil(view.bottom - box.top);
			if (box.height === 0 || width <= 0 || height <= 0) return clear();
			placement.style.setProperty("--limit-row-width", `${width}px`);
			placement.style.setProperty("--limit-row-height", `${height}px`);
			placement.setAttribute("data-limit-row", "");
		};
		measure();
		if (typeof ResizeObserver === "undefined") return clear;
		const observer = new ResizeObserver(measure);
		for (const element of [row, row.parentElement, scroller]) if (element) observer.observe(element);
		return () => {
			observer.disconnect();
			clear();
		};
	});
	return <div ref={ref} className="chat-composer-limit-row flex max-w-full flex-col items-end gap-2 self-end pb-2 empty:hidden">{children}</div>;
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
	resumeDisabled = false,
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
	const scheduled = usageLimit.autoResume;
	const showResume = onResume && (picked || (resetAt === undefined && !scheduled && now >= lookupEndsAt));
	const lookingUp = !picked && !scheduled && resetAt === undefined && now < lookupEndsAt;
	const showAutoResume = onAutoResumeChange && (scheduled || lookingUp || (resetAt !== undefined && !ready));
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
			{showAutoResume && !scheduled && !picked ? hint : null}
			{scheduled ? (
				<span role="status" className="text-pretty text-xs text-muted-foreground">
					{ready ? t("chat.usageLimit.waiting") : resetTime ? t("chat.usageLimit.scheduledAt", { time: resetTime }) : t("chat.usageLimit.scheduled")}
				</span>
			) : showAutoResume && lookingUp ? (
				<span role="status" className="chat-working-sweep-host text-xs">
					<span className="chat-working-shimmer chat-working-shimmer--swept">{t("chat.usageLimit.loadingReset")}</span>
					<WorkingSweep text={t("chat.usageLimit.loadingReset")} />
				</span>
			) : showAutoResume && resetTime ? (
				<span className="text-pretty text-xs text-muted-foreground">{t("chat.usageLimit.resetsAt", { time: resetTime })}</span>
			) : null}
			{showResume ? (
				<Button
					loading={pending} loadingLabel={t("settings.harness.working")}
					type="button" size="sm" variant="primary" onClick={onResume}
					disabled={disabled || resumeDisabled}
				>
					<Play aria-hidden="true" className="size-icon-sm" />
					{resumeOn ? t("chat.usageLimit.resumeOn", { name: resumeOn }) : t("chat.usageLimit.resume")}
				</Button>
			) : null}
			{showAutoResume ? (
				<Button
					type="button" size="sm" variant={scheduled ? "ghost" : "secondary"}
					onClick={() => onAutoResumeChange?.(!usageLimit.autoResume)}
					disabled={pending || lookingUp || (!scheduled && disabled)}
				>
					{t(usageLimit.autoResume ? "chat.usageLimit.cancelAutoResume" : "chat.usageLimit.autoResume")}
				</Button>
			) : null}
			{actionError ? <p role="alert" className="basis-full whitespace-pre-wrap wrap-anywhere text-pretty text-xs text-destructive">{actionError}</p> : null}
		</div>
	);
}

import { createContext, Fragment, useContext, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Clock, Eye } from "@/components/app-icons";
import type { OrchestratorFollowUp, OrchestratorFollowUps } from "../../hooks/useOrchestratorFollowUps";
import type { MessageKey } from "../../i18n";
import { useUiStore } from "../../stores/ui-store";
import { apiErrorMessage } from "../../lib/api-client";
import { skipIntroScreens } from "../../lib/skip-intro-screens";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverAnchor, PopoverArrow, PopoverContent } from "../ui/popover";

const WATCH_EVENT_KEYS: Record<string, MessageKey> = {
	ci_finished: "followUps.pr.ciFinished",
	closed: "followUps.pr.closed",
	new_commits: "followUps.pr.newCommits",
	review_requested: "followUps.pr.reviewRequested",
	addressed: "followUps.pr.addressed",
	done: "followUps.worker.done",
	needs_input: "followUps.worker.needsYou",
	blocked: "followUps.worker.needsYou",
	stuck: "followUps.worker.needsYou",
	silent: "followUps.worker.silent",
	checkpoint: "followUps.worker.confirms",
	any: "followUps.worker.confirms",
	user_replied: "followUps.user.replied",
	question_answered: "followUps.user.answered",
	user_returned: "followUps.user.returned",
};

/** "Today 9:00", "Tomorrow 9:00", "Fri 9:00" or "Jan 3, 9:00", in the reader's locale. */
export function followUpTimeText(iso: string, language?: string, now = new Date()): string {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return "";
	const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	const ahead = Math.round((day(at) - day(now)) / 86_400_000);
	const time = new Intl.DateTimeFormat(language, { hour: "numeric", minute: "2-digit" }).format(at);
	if (ahead === 0 || ahead === 1 || ahead === -1) {
		const word = new Intl.RelativeTimeFormat(language, { numeric: "auto" }).format(ahead, "day");
		return `${word.charAt(0).toLocaleUpperCase(language)}${word.slice(1)} ${time}`;
	}
	if (ahead > 1 && ahead < 7) return new Intl.DateTimeFormat(language, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(at);
	return new Intl.DateTimeFormat(language, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at);
}

/** A PR as the chat names it: "#412". */
function shortPr(pr: string): string {
	const at = pr.lastIndexOf("#");
	return at >= 0 ? pr.slice(at) : pr;
}

export function isReminder(f: OrchestratorFollowUp): boolean {
	return f.kind === "timer";
}

/** What it waits for, in words: "until CI finishes", "for new commits". */
export function followUpCondition(f: OrchestratorFollowUp, t: TFunction): string {
	const key = f.event ? WATCH_EVENT_KEYS[f.event] : undefined;
	return key ? t(key) : "";
}

/** The quiet line's words: "Watching #412 until CI finishes", "Reminder set · Tomorrow 9:00 · Call the bank". */
export function followUpLineText(f: OrchestratorFollowUp, t: TFunction, language: string | undefined, workerName?: string): string {
	if (isReminder(f)) {
		const set = f.dueAt ? t("followUps.line.reminderAt", { time: followUpTimeText(f.dueAt, language) }) : t("followUps.line.reminder");
		return `${set} · ${f.instruction}`;
	}
	const condition = followUpCondition(f, t);
	if (f.target === "pr") return t("followUps.line.watching", { what: shortPr(f.pr ?? ""), condition });
	if (f.target === "user") return condition || t("followUps.line.waitingOnYou");
	return t("followUps.line.watching", { what: workerName || t("followUps.aWorker"), condition });
}

type TurnFollowUpsValue = {
	followUps: OrchestratorFollowUp[];
	ops: OrchestratorFollowUps;
	workerName: (id: string) => string | undefined;
	onManage?: () => void;
};

const TurnFollowUps = createContext<TurnFollowUpsValue | null>(null);

/** Gives a bot's chat the reminders and watches its orchestrator set up, so each reply shows the ones it set up. */
export function TurnFollowUpsProvider({ ops, workerName, onManage, children }: {
	ops?: OrchestratorFollowUps;
	workerName: (id: string) => string | undefined;
	onManage?: () => void;
	children: ReactNode;
}) {
	const value = useMemo(() => (ops?.data ? { followUps: ops.data, ops, workerName, onManage } : null), [ops, workerName, onManage]);
	return <TurnFollowUps.Provider value={value}>{children}</TurnFollowUps.Provider>;
}

export type FiredKind = "reminder" | "watch";

/** The turn's open reminders and watches, and which kinds fired into it. */
export function useTurnFollowUps(turnId: string | undefined): { set: OrchestratorFollowUp[]; fired: FiredKind[]; hinted: boolean } {
	const value = useContext(TurnFollowUps);
	return useMemo(() => {
		if (!value || !turnId) return { set: [], fired: [], hinted: false };
		const open = value.followUps.filter((f) => f.status === "open" && f.createdTurnId);
		const set = open.filter((f) => f.createdTurnId === turnId);
		const woke = value.followUps.filter((f) => f.firedTurnId === turnId);
		return {
			set,
			fired: [...(woke.some(isReminder) ? ["reminder" as const] : []), ...(woke.some((f) => !isReminder(f)) ? ["watch" as const] : [])],
			hinted: set.length > 0 && open.at(-1)?.createdTurnId === turnId,
		};
	}, [turnId, value]);
}

/** The muted label on a reply a reminder or a watch woke the orchestrator for. */
export function FollowUpFiredLabel({ kind }: { kind: FiredKind }) {
	const { t } = useTranslation();
	const Icon = kind === "reminder" ? Clock : Eye;
	return (
		<div className="flex items-center gap-1.5 text-caption text-muted-foreground" data-follow-up-fired={kind}>
			<Icon className="size-icon-xs" aria-hidden="true" />
			<span>{t(kind === "reminder" ? "followUps.firedLabel" : "followUps.watchFiredLabel")}</span>
		</div>
	);
}

/** The quiet lines under the reply that set reminders or watches up; the newest one teaches them once. */
export function TurnFollowUpLines({ followUps, hinted }: { followUps: OrchestratorFollowUp[]; hinted: boolean }) {
	const { t } = useTranslation();
	const value = useContext(TurnFollowUps);
	if (!value || followUps.length === 0) return null;
	return (
		<div className="flex flex-col gap-1" data-follow-up-lines="">
			{followUps.map((f, index) => (
				<Fragment key={f.id}>
					<FollowUpQuietLine followUp={f} value={value} hinted={hinted && index === followUps.length - 1} />
					{value.ops.cancelErrors.has(f.id) ? <p role="alert" className="text-caption text-error wrap-anywhere">{apiErrorMessage(value.ops.cancelErrors.get(f.id), t("followUps.panel.removeFailed"))}</p> : null}
				</Fragment>
			))}
		</div>
	);
}

function FollowUpQuietLine({ followUp, value, hinted }: { followUp: OrchestratorFollowUp; value: TurnFollowUpsValue; hinted: boolean }) {
	const { t, i18n } = useTranslation();
	const seen = useUiStore((state) => state.followUpLineHintSeen);
	const markSeen = useUiStore((state) => state.markFollowUpLineHintSeen);
	const reminder = isReminder(followUp);
	const removing = value.ops.canceling.includes(followUp.id);
	const Icon = reminder ? Clock : Eye;
	const teaching = hinted && !seen && !skipIntroScreens;
	const line = (
		<div className={cn("flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground", teaching && "relative")} data-follow-up-line={followUp.id}>
			{/* 50px: the narrowest anchor whose middle the hint's arrow reaches without moving the panel. */}
			{teaching ? <PopoverAnchor aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-12.5" /> : null}
			<Icon className="size-icon-xs shrink-0" aria-hidden="true" />
			<span className="min-w-0 truncate" title={followUp.instruction}>
				{followUpLineText(followUp, t, i18n.language, followUp.workerSessionId ? value.workerName(followUp.workerSessionId) : undefined)}
			</span>
			{reminder && value.ops.cancel ? (
				<>
					<span aria-hidden="true">·</span>
					<Button type="button" variant="link" className="shrink-0" disabled={removing} onClick={() => value.ops.cancel?.(followUp.id)}>{t("followUps.undo")}</Button>
				</>
			) : !reminder && value.onManage ? (
				<>
					<span aria-hidden="true">·</span>
					<Button type="button" variant="link" className="shrink-0" onClick={value.onManage}>{t("followUps.manage")}</Button>
				</>
			) : null}
		</div>
	);
	if (!teaching) return line;
	return (
		<Popover open>
			{line}
			<PopoverContent
				side="bottom"
				align="start"
				sideOffset={8}
				hideWhenDetached
				data-follow-up-hint=""
				aria-label={t("followUps.hint.title")}
				className="w-64"
				onOpenAutoFocus={(event) => event.preventDefault()}
				onCloseAutoFocus={(event) => event.preventDefault()}
				onInteractOutside={(event) => event.preventDefault()}
				onEscapeKeyDown={markSeen}
			>
				<div className="flex flex-col p-3">
				<p className="text-control font-medium text-foreground">{t("followUps.hint.title")}</p>
				<p className="mt-1 text-xs text-muted-foreground">{t("followUps.hint.body")}</p>
				<div className="mt-3 flex justify-end">
					<Button type="button" size="xs" variant="primary" onClick={markSeen}>{t("followUps.hint.gotIt")}</Button>
				</div>
				</div>
				<PopoverArrow />
			</PopoverContent>
		</Popover>
	);
}

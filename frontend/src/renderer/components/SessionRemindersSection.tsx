import { InspectorSection } from "@aoagents/product-ui";
import { AlarmClock, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useCancelReminderMutation, useSessionRemindersQuery } from "../hooks/useSessionReminders";
import type { ReminderDTO } from "../lib/reminders";
import type { WorkspaceSession } from "../types/workspace";

const sameDayFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const otherDayFormatter = new Intl.DateTimeFormat(undefined, {
	weekday: "short",
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
});

export function formatReminderDue(dueAt: string, now = new Date()): string {
	const due = new Date(dueAt);
	return due.toDateString() === now.toDateString() ? sameDayFormatter.format(due) : otherDayFormatter.format(due);
}

/**
 * The inspector's Scheduled follow-ups section: what the agent scheduled into
 * this session with `ao remind`, soonest first, each with a cancel button.
 * Reminders live on this computer's daemon, so remote and Cloud sessions have
 * none here. Nothing renders while there are none.
 */
export function SessionRemindersSection({ session }: { session: WorkspaceSession }) {
	return session.hostId || session.cloud ? null : <PendingReminders sessionId={session.id} />;
}

function PendingReminders({ sessionId }: { sessionId: string }) {
	const { t } = useTranslation();
	const { data: reminders } = useSessionRemindersQuery(sessionId);
	if (!reminders || reminders.length === 0) return null;
	return (
		<InspectorSection surface={false} title={t("chat.reminders.label")}>
			<ul aria-label={t("chat.reminders.label")} className="m-0 flex list-none flex-col gap-0.5 p-0" data-testid="session-reminders">
				{reminders.map((reminder) => <ReminderRow key={reminder.id} reminder={reminder} sessionId={sessionId} />)}
			</ul>
		</InspectorSection>
	);
}

// Each row owns its cancel request, so overlapping cancels keep their own
// pending state and each failure is reported on its own row.
function ReminderRow({ reminder, sessionId }: { reminder: ReminderDTO; sessionId: string }) {
	const { t } = useTranslation();
	const cancel = useCancelReminderMutation(sessionId);
	const label = reminder.name || reminder.message;
	return (
		<li className="flex min-w-0 flex-col gap-0.5">
			<div className="flex min-w-0 items-center gap-2 text-sm">
				<AlarmClock aria-hidden="true" className="size-3.5 shrink-0 text-settings-muted" />
				<span className="min-w-0 flex-1 truncate" title={reminder.message}>
					{t("chat.reminders.item", { time: formatReminderDue(reminder.dueAt), label })}
				</span>
				<button
					type="button"
					disabled={cancel.isPending}
					onClick={() => cancel.mutate(reminder.id)}
					className="flex size-6 shrink-0 items-center justify-center rounded-md text-settings-muted transition-[scale,background-color,color] duration-150 ease-out hover:bg-interactive-hover hover:text-destructive active:scale-[0.96] disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none motion-reduce:active:scale-100"
					aria-label={t("chat.reminders.cancel")}
					title={t("chat.reminders.cancel")}
				>
					<X aria-hidden="true" className="shrink-0" width={12} height={12} strokeWidth={2} />
				</button>
			</div>
			{cancel.isError ? <p role="alert" className="m-0 pl-5.5 text-xs text-destructive">{t("chat.reminders.cancelFailed")}</p> : null}
		</li>
	);
}

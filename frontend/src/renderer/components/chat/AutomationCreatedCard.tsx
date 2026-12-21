import { useTranslation } from "react-i18next";
import { CalendarClock } from "@/components/app-icons";
import { useScheduleLabel } from "../../hooks/useScheduleLabel";
import { agentLabel } from "../../lib/agent-options";
import type { ConversationActivity } from "../../types/conversation";
import { Button } from "../ui/button";
import { useChatAoLinkOpen } from "./ChatMarkdown";

export function AutomationCreatedCard({ activity, remote }: { activity: ConversationActivity; remote: boolean }) {
	const { t } = useTranslation();
	const openLink = useChatAoLinkOpen();
	const scheduleLabel = useScheduleLabel();
	const detail = activity.detail;
	const id = detail?.automationId;
	const name = detail?.displayName ?? "";
	const meta = [
		detail?.trigger === "call" ? t("automations.whenCalled") : detail?.rrule ? scheduleLabel(detail.rrule) : "",
		detail?.harness ? agentLabel(detail.harness) : t("automations.projectDefault"),
		detail?.paused ? t("automations.paused") : "",
	].filter(Boolean).join(" · ");
	return (
		<div role="group" aria-label={name} data-testid="automation-created" className="flex w-full min-w-0 max-w-lg items-center gap-3 rounded-[var(--radius-chat-bubble)] bg-card p-1.5">
			<span aria-hidden="true" className="flex size-control-md shrink-0 items-center justify-center rounded-md bg-muted text-foreground">
				<CalendarClock className="size-icon-md" />
			</span>
			<div className="min-w-0 flex-1 py-1">
				<p className="text-caption text-passive">{t("chat.action.automation.created")}</p>
				<p className="truncate text-control font-medium text-foreground">{name}</p>
				{meta ? <p className="truncate text-xs text-muted-foreground">{meta}</p> : null}
			</div>
			{id && openLink && !remote ? (
				<Button type="button" size="sm" variant="secondary" onClick={() => openLink(`ao://automations/${encodeURIComponent(id)}`)}>
					{t("chat.action.openAutomation")}
				</Button>
			) : null}
		</div>
	);
}

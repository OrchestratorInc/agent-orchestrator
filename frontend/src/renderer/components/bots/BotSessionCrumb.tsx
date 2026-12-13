import { useNavigate } from "@tanstack/react-router";
import { Bot, ChevronRight } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { useBots } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { Button } from "../ui/button";
import { BotMascot } from "./BotMascot";

/**
 * In a session a bot started, the way back to that bot: its face and name,
 * then a chevron before the session's own tab ("Bot 1 › Worker 1"). Nothing
 * for any other session, or while Bots Experience is off.
 */
export function BotSessionCrumb({ botId, ownerName }: { botId?: string; ownerName?: string }) {
	// Most sessions have no bot: those read no settings and no bots at all.
	return (
		<>
			{botId ? <BotCrumb botId={botId} /> : null}
			{ownerName ? <OwnerCrumb name={ownerName} /> : null}
		</>
	);
}

function OwnerCrumb({ name }: { name: string }) {
	const { t } = useTranslation();
	return (
		<nav aria-label={t("common.breadcrumb")} className="flex min-w-0 max-w-48 shrink items-center gap-1 pl-1 pr-1" data-bot-session-crumb="">
			<span className="flex min-w-0 shrink items-center gap-2 px-2 text-sm font-medium" title={name}>
				<Bot aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
				<span className="min-w-0 truncate">{name}</span>
			</span>
			<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
		</nav>
	);
}

function BotCrumb({ botId }: { botId: string }) {
	const enabled = useBotsExperience();
	return enabled ? <Crumb botId={botId} /> : null;
}

function Crumb({ botId }: { botId: string }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const bot = useBots().data?.find((item) => item.id === botId);
	if (!bot) return null;
	return (
		// Capped and shrinkable, so a long bot name truncates and the tabs keep their room.
		<nav aria-label={t("common.breadcrumb")} className="flex min-w-0 max-w-48 shrink items-center gap-1 pl-1 pr-1 [-webkit-app-region:no-drag]" data-bot-session-crumb="">
			<Button
				type="button"
				variant="quiet"
				size="sm"
				className="min-w-0 shrink gap-2 px-2 text-sm font-medium"
				aria-label={t("bots.sidebar.open", { name: bot.name })}
				onClick={() => void navigate({ to: "/bots/$botId", params: { botId: bot.id } })}
			>
				<BotMascot color={bot.color} baton={false} size="sm" />
				<span className="min-w-0 truncate">{bot.name}</span>
			</Button>
			<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
		</nav>
	);
}

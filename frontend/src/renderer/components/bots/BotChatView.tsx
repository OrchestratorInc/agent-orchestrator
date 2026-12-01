import { useNavigate } from "@tanstack/react-router";
import { PanelRight } from "@/components/app-icons";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, useBot } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { useSettings } from "../../hooks/useSettings";
import { useWorkspaceSession } from "../../hooks/useWorkspaceQuery";
import { isBotChatItemVisible } from "../../lib/bot-chat";
import { apiErrorMessage } from "../../lib/api-client";
import { SessionChatSurface } from "../chat/SessionChatSurface";
import { noDragStyle, PageTopbar } from "../PageTopbar";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { BotMascot } from "./BotMascot";
import { BotPanel } from "./BotPanel";

function BotHeader({ bot, onOpenPanel }: { bot: Bot; onOpenPanel: () => void }) {
	const { t } = useTranslation();
	const repos = bot.repos.map((repo) => repo.name).join(", ");
	return (
		<div className="flex min-w-0 items-center gap-2" style={noDragStyle}>
			<BotMascot color={bot.color} size="sm" />
			<Pressable
				className="min-w-0 truncate rounded-sm text-sm font-semibold text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
				onClick={onOpenPanel}
				title={t("bots.openPanel")}
			>
				<h1 className="truncate">{bot.name}</h1>
			</Pressable>
			{repos ? <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={repos}>{repos}</span> : null}
		</div>
	);
}

function Notice({ children, alert }: { children: string; alert?: boolean }) {
	return (
		<div className="flex h-full items-center justify-center p-6">
			<p role={alert ? "alert" : "status"} className={alert ? "text-sm text-error" : "text-sm text-muted-foreground"}>{children}</p>
		</div>
	);
}

/**
 * A bot's chat: the ordinary chat view on the bot's home session, under a
 * header with the bot's mascot, name and repos, with the bot's right panel
 * beside it. Only the user's messages and the bot's replies are drawn; worker
 * reports and other messages the user did not write are hidden by origin.
 * Renders nothing, and goes home, while the Bots Experience is off.
 */
export function BotChatView({ botId, panelOpen, onPanelOpenChange }: {
	botId: string;
	panelOpen: boolean;
	onPanelOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const enabled = useBotsExperience();
	const { settings } = useSettings();
	const settingsLoaded = Boolean(settings);
	useEffect(() => {
		if (settingsLoaded && !enabled) void navigate({ to: "/" });
	}, [enabled, navigate, settingsLoaded]);

	const { data: bot, error, isLoading } = useBot(enabled ? botId : undefined);
	const homeSessionId = bot?.homeSessionId ?? "";
	const { data: home } = useWorkspaceSession(homeSessionId, undefined, Boolean(homeSessionId));

	if (!enabled) return null;
	if (!bot) {
		if (isLoading) return <Notice>{t("bots.loading")}</Notice>;
		return <Notice alert>{error ? apiErrorMessage(error, t("bots.loadFailed")) : t("bots.loadFailed")}</Notice>;
	}
	return (
		<div className="flex h-full min-h-0 flex-col" data-bot-id={bot.id}>
			<PageTopbar
				lead={<BotHeader bot={bot} onOpenPanel={() => onPanelOpenChange(true)} />}
				actions={
					<Button
						variant="quiet"
						size="icon-sm"
						aria-label={t("bots.togglePanel")}
						title={t("bots.togglePanel")}
						aria-pressed={panelOpen}
						onClick={() => onPanelOpenChange(!panelOpen)}
					>
						<PanelRight aria-hidden="true" />
					</Button>
				}
			/>
			<div className="flex min-h-0 flex-1">
				<div className="relative min-w-0 flex-1">
					{!homeSessionId ? (
						<Notice alert>{t("bots.noHome")}</Notice>
					) : home ? (
						<SessionChatSurface key={home.id} session={home} itemFilter={isBotChatItemVisible} />
					) : (
						<Notice>{t("bots.loading")}</Notice>
					)}
				</div>
				{panelOpen ? (
					<aside aria-label={t("bots.panel")} className="w-80 shrink-0 overflow-y-auto border-l border-border">
						<BotPanel bot={bot} />
					</aside>
				) : null}
			</div>
		</div>
	);
}

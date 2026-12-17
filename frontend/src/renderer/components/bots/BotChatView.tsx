import { TriangleAlert } from "@/components/app-icons";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useLeaveBot } from "../../hooks/useBotReturnPlace";
import { type Bot, isBotNotFound, useBot } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { useSettings } from "../../hooks/useSettings";
import { apiErrorMessage } from "../../lib/api-client";
import { BotChatSurface, BotNotice } from "./BotChatSurface";
import { StandaloneBotOpsProvider, standaloneBotView } from "./bot-ops";

/**
 * A standalone bot's page: its BotChatSurface, changing the bot through the
 * bots API. Renders nothing, and goes home, while the Bots Experience is off;
 * a bot that is gone sends the user back where they were.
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
	// A bot that is gone (deleted, or a stale link) sends the user back where they were.
	const gone = !bot && isBotNotFound(error);
	const leaveBot = useLeaveBot();
	useEffect(() => {
		if (gone) void leaveBot();
		// eslint-disable-next-line react-hooks/exhaustive-deps -- leave once when the bot turns out to be gone
	}, [gone]);

	if (!enabled) return null;
	if (!bot) {
		if (gone) return null;
		if (isLoading) return <BotNotice>{t("bots.loading")}</BotNotice>;
		return <BotNotice alert>{error ? apiErrorMessage(error, t("bots.loadFailed")) : t("bots.loadFailed")}</BotNotice>;
	}
	return <StandaloneBot bot={bot} panelOpen={panelOpen} onPanelOpenChange={onPanelOpenChange} />;
}

function StandaloneBot({ bot, panelOpen, onPanelOpenChange }: { bot: Bot; panelOpen: boolean; onPanelOpenChange: (open: boolean) => void }) {
	const { t } = useTranslation();
	return (
		<StandaloneBotOpsProvider bot={bot}>
			<BotChatSurface
				key={bot.id}
				bot={standaloneBotView(bot)}
				banner={
					<div
						role="note"
						data-bots-deprecation=""
						className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-4 py-2 text-xs text-warning"
					>
						<TriangleAlert aria-hidden="true" className="size-icon-sm shrink-0" />
						<span>{t("settings.botsExperienceDeprecated")}</span>
					</div>
				}
				panelOpen={panelOpen}
				onPanelOpenChange={onPanelOpenChange}
			/>
		</StandaloneBotOpsProvider>
	);
}

import { useLayoutEffect } from "react";
import { useBotPanelOpen, useUiStore } from "../stores/ui-store";

/**
 * A bot's right panel, kept per bot like a session's panel, so leaving for a
 * session and coming back finds it as it was, however the user comes back.
 * `openFromLink` (?panel=true, from onboarding and quick create) opens it once:
 * it is saved for the bot, then `dropLink` takes it out of the address.
 */
export function useBotPanel(botId: string, openFromLink: boolean, dropLink: () => void): [boolean, (open: boolean) => void] {
	const setPanelOpen = useUiStore((state) => state.setBotPanelOpen);
	const stored = useBotPanelOpen(botId);
	useLayoutEffect(() => {
		if (!openFromLink) return;
		setPanelOpen(botId, true);
		dropLink();
		// eslint-disable-next-line react-hooks/exhaustive-deps -- once per link, not per new dropLink
	}, [botId, openFromLink, setPanelOpen]);
	return [stored || openFromLink, (open) => setPanelOpen(botId, open)];
}

import { useNavigate } from "@tanstack/react-router";
import { openBotOnboarding } from "../stores/bot-onboarding-store";

/** Opens a bot's chat, with the right panel when its details are worth a look. */
export function useOpenBot() {
	const navigate = useNavigate();
	return (botId: string, panel = false) =>
		navigate({ to: "/bots/$botId", params: { botId }, search: panel ? { panel: true } : {} });
}

/**
 * The + entry: the pop-up (character, colour and name) every time, which then
 * opens the new bot's chat. Always available, whatever other bots are doing.
 */
export function useStartBotCreation() {
	const start = async () => openBotOnboarding();
	return { start };
}

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { apiErrorMessage } from "../lib/api-client";
import { quickBotDefaults } from "../lib/bots";
import { openBotOnboarding } from "../stores/bot-onboarding-store";
import { useUiStore } from "../stores/ui-store";
import { type Bot, botsQueryOptions, useCreateBot } from "./useBots";
import { botAgentSettings, useDefaultBotAgent } from "./useDefaultBotAgent";

/** Opens a bot's chat, with the right panel when its details are worth a look. */
export function useOpenBot() {
	const navigate = useNavigate();
	return (botId: string, panel = false) =>
		navigate({ to: "/bots/$botId", params: { botId }, search: panel ? { panel: true } : {} });
}

/**
 * Quick create: a bot with defaults (the next "Bot N", the next unused colour,
 * the last-used repo, the default agent, no objective), then its chat with the
 * right panel showing each default ready to change.
 */
export function useQuickCreateBot() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const create = useCreateBot();
	const openBot = useOpenBot();
	const { agent } = useDefaultBotAgent();
	const [error, setErrorState] = useState<string>();
	// The + and the palette close before this settles, so a failure is also a toast.
	const setError = (message: string | undefined) => {
		setErrorState(message);
		if (message) useUiStore.getState().showGlobalToast(message, undefined, { tone: "error" });
	};
	const quickCreate = async (): Promise<Bot | undefined> => {
		setError(undefined);
		if (!agent) {
			setError(t("bots.noAgent"));
			return undefined;
		}
		try {
			const bots = await queryClient.fetchQuery({ ...botsQueryOptions, staleTime: 0 });
			const bot = await create.mutateAsync({ ...quickBotDefaults(bots), settings: botAgentSettings(agent) });
			await openBot(bot.id, true);
			return bot;
		} catch (err) {
			setError(apiErrorMessage(err, t("bots.createFailed")));
			return undefined;
		}
	};
	return { quickCreate, pending: create.isPending, error };
}

/** The + entry: the guided onboarding for the first bot, quick create after that. */
export function useStartBotCreation() {
	const queryClient = useQueryClient();
	const quick = useQuickCreateBot();
	const start = async () => {
		const bots = await queryClient.fetchQuery({ ...botsQueryOptions, staleTime: 0 }).catch(() => undefined);
		if (!bots || bots.length === 0) {
			openBotOnboarding();
			return;
		}
		await quick.quickCreate();
	};
	return { start, pending: quick.pending, error: quick.error };
}

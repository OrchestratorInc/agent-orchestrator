import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { apiErrorCode, apiErrorMessage } from "../lib/api-client";
import { quickBotDefaults } from "../lib/bots";
import { openBotOnboarding } from "../stores/bot-onboarding-store";
import { useUiStore } from "../stores/ui-store";
import { addCreatingBot, removeCreatingBot, useBotPendingStore } from "../stores/bot-pending-store";
import { type Bot, botsQueryKey, botsQueryOptions, useCreateBot } from "./useBots";
import { botAgentSettings, useDefaultBotAgent } from "./useDefaultBotAgent";

/** Opens a bot's chat, with the right panel when its details are worth a look. */
export function useOpenBot() {
	const navigate = useNavigate();
	return (botId: string, panel = false) =>
		navigate({ to: "/bots/$botId", params: { botId }, search: panel ? { panel: true } : {} });
}

/**
 * Quick create: a bot with defaults (the next "Bot N", the next unused colour,
 * the default agent), then its page, where it asks its repos. The API
 * takes a while (it starts the bot's home session), so the sidebar shows a
 * Creating… row at once and more bots can be started meanwhile; each takes
 * a name and colour none of the others has. The new bot's page opens only if
 * the user is still where they started it: `startedAt` is the location at the
 * click, taken before anything is awaited (by default, when this is called).
 */
export function useQuickCreateBot() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const router = useRouter();
	const create = useCreateBot();
	const openBot = useOpenBot();
	const defaultAgent = useDefaultBotAgent();
	const [error, setErrorState] = useState<string>();
	// The + and the palette close before this settles, so a failure is also a toast.
	const setError = (message: string | undefined) => {
		setErrorState(message);
		if (message) useUiStore.getState().showGlobalToast(message, undefined, { tone: "error" });
	};
	const quickCreate = async (startedAt = router.state?.location.href): Promise<Bot | undefined> => {
		setError(undefined);
		// Readiness may still be loading when + is pressed early: wait for it.
		const agent = await defaultAgent.resolve().catch(() => "");
		if (!agent) {
			setError(t("bots.noAgent"));
			return undefined;
		}
		const key = crypto.randomUUID();
		try {
			const bots = await queryClient.fetchQuery({ ...botsQueryOptions, staleTime: 0 });
			// A name can be taken by a bot the list no longer shows (one still being
			// deleted): the API says so, and the next free name is tried instead.
			const taken: { name: string; color: string }[] = [...bots, ...useBotPendingStore.getState().creating];
			const { color } = quickBotDefaults(taken);
			let bot: Bot | undefined;
			for (let attempt = 0; !bot; attempt++) {
				const defaults = { ...quickBotDefaults(taken), color };
				removeCreatingBot(key);
				addCreatingBot({ key, name: defaults.name, color: defaults.color });
				try {
					bot = await create.mutateAsync({ ...defaults, settings: botAgentSettings(agent) });
				} catch (err) {
					if (apiErrorCode(err) !== "BOT_NAME_EXISTS" || attempt >= 4) throw err;
					taken.push({ name: defaults.name, color });
				}
			}
			// The list has the bot before its Creating… row goes, so the row never blinks.
			queryClient.setQueryData<Bot[]>(botsQueryKey, (list) => (list && !list.some((item) => item.id === bot.id) ? [...list, bot] : list));
			removeCreatingBot(key);
			if (router.state?.location.href === startedAt) await openBot(bot.id);
			return bot;
		} catch (err) {
			setError(apiErrorMessage(err, t("bots.createFailed")));
			return undefined;
		} finally {
			removeCreatingBot(key);
		}
	};
	return { quickCreate, error };
}

/**
 * The + entry: the guided onboarding for the first bot, quick create after
 * that. Always available, whatever other bots are doing.
 */
export function useStartBotCreation() {
	const queryClient = useQueryClient();
	const router = useRouter();
	const quick = useQuickCreateBot();
	const start = async () => {
		// Where the user clicked, before any wait: moving on meanwhile keeps them there.
		const startedAt = router.state?.location.href;
		const bots = await queryClient.fetchQuery({ ...botsQueryOptions, staleTime: 0 }).catch(() => undefined);
		const creating = useBotPendingStore.getState().creating.length > 0;
		if (!creating && (!bots || bots.length === 0)) {
			openBotOnboarding();
			return;
		}
		await quick.quickCreate(startedAt);
	};
	return { start, error: quick.error };
}

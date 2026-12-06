import { create } from "zustand";

/** A bot being created: shown as a row in the sidebar until the API returns it. */
export type CreatingBot = { key: string; name: string; color: string };

/**
 * Bots on their way in or out. Creating and deleting a bot can take a while
 * (the API starts or stops its sessions), so the sidebar shows these rows at
 * once and the user carries on meanwhile.
 */
type BotPendingState = {
	creating: CreatingBot[];
	deleting: Record<string, true>;
};

export const useBotPendingStore = create<BotPendingState>(() => ({ creating: [], deleting: {} }));

export function addCreatingBot(bot: CreatingBot) {
	useBotPendingStore.setState((state) => ({ creating: [...state.creating, bot] }));
}

export function removeCreatingBot(key: string) {
	useBotPendingStore.setState((state) => ({ creating: state.creating.filter((bot) => bot.key !== key) }));
}

export function markBotDeleting(botId: string) {
	useBotPendingStore.setState((state) => ({ deleting: { ...state.deleting, [botId]: true } }));
}

export function clearBotDeleting(botId: string) {
	useBotPendingStore.setState((state) => {
		const { [botId]: _gone, ...deleting } = state.deleting;
		return { deleting };
	});
}

export function isBotDeleting(botId: string): boolean {
	return Boolean(useBotPendingStore.getState().deleting[botId]);
}

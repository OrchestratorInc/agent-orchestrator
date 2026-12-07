import { create } from "zustand";

/**
 * Bots on their way out. Deleting a bot can take a while (the API stops its
 * sessions), so the sidebar shows its row as Deleting… at once and the user
 * carries on meanwhile.
 */
type BotPendingState = {
	deleting: Record<string, true>;
};

export const useBotPendingStore = create<BotPendingState>(() => ({ deleting: {} }));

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

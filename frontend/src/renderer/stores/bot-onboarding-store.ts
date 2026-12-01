import { create } from "zustand";

/** Whether the full-window bot onboarding is open. One overlay, mounted in the shell. */
type BotOnboardingState = {
	open: boolean;
	setOpen: (open: boolean) => void;
};

export const useBotOnboardingStore = create<BotOnboardingState>((set) => ({
	open: false,
	setOpen: (open) => set({ open }),
}));

/** Opens the guided bot onboarding (name and colour, repos, objective). */
export function openBotOnboarding() {
	useBotOnboardingStore.getState().setOpen(true);
}

export function closeBotOnboarding() {
	useBotOnboardingStore.getState().setOpen(false);
}

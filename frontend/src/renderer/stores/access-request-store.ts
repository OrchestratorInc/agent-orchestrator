import { create } from "zustand";

/** The session whose access requests an opened notification asks to see, until its Share dialog shows them. */
export const useAccessRequestStore = create<{
	sessionId: string | null;
	show: (sessionId: string) => void;
	clear: () => void;
}>((set) => ({
	sessionId: null,
	show: (sessionId) => set({ sessionId }),
	clear: () => set({ sessionId: null }),
}));

import { create } from "zustand";

/** The session and request an opened notification is about, until its Share dialog shows them. */
export const useAccessRequestStore = create<{
	sessionId: string | null;
	requestId: string | null;
	show: (sessionId: string, requestId?: string) => void;
	clear: () => void;
}>((set) => ({
	sessionId: null,
	requestId: null,
	show: (sessionId, requestId) => set({ sessionId, requestId: requestId ?? null }),
	clear: () => set({ sessionId: null, requestId: null }),
}));

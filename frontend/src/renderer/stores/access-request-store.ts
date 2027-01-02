import { create } from "zustand";

/** The session and request an opened notification is about, until a dialog shows them; orgId only when Share can't, for a session outside the organization shown. */
export const useAccessRequestStore = create<{
	sessionId: string | null;
	requestId: string | null;
	orgId: string | null;
	show: (sessionId: string, requestId?: string, orgId?: string) => void;
	clear: () => void;
}>((set) => ({
	sessionId: null,
	requestId: null,
	orgId: null,
	show: (sessionId, requestId, orgId) => set({ sessionId, requestId: requestId ?? null, orgId: orgId ?? null }),
	clear: () => set({ sessionId: null, requestId: null, orgId: null }),
}));

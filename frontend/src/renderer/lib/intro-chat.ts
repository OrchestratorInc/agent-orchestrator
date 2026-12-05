import { useSyncExternalStore } from "react";

// The chat-first onboarding's chat (components/onboarding/IntroChat.tsx), shown
// on Home once setup finishes for installs in the `chat` variant. Its
// conversation lives for this launch only. Storage only remembers that it was
// open, so a launch after one that quit mid-chat lands on Home with Add
// Project instead (docs/onboarding.md).

export type IntroChatMessage = {
	id: string;
	from: "ao" | "user";
	text: string;
};

export type IntroChatState = {
	open: boolean;
	openedAt: number;
	/** Before the agent: the tapped answer, its fixed reply, and a typed message whose agent failed to start. */
	messages: IntroChatMessage[];
	/** Messages the person sent: the first answer, tapped or typed, and every later one. */
	messagesSent: number;
	/** The standalone chat the first typed message started; the page shows its real chat from then. */
	sessionId?: string;
	harness?: string;
	/** The first typed message, while its agent starts. */
	starting?: string;
	/** The agent sent nothing within 15 seconds: the fixed reply shows above the actions. */
	fallback: boolean;
};

const STORAGE_KEY = "ao.introChat";
// Tells this launch's record apart from an earlier launch's.
const LAUNCH_ID = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Math.random());

const closed: IntroChatState = { open: false, openedAt: 0, messages: [], messagesSent: 0, fallback: false };
let state: IntroChatState = closed;
const listeners = new Set<() => void>();

function emit() {
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function getIntroChat(): IntroChatState {
	return state;
}

export function useIntroChat(): IntroChatState {
	return useSyncExternalStore(subscribe, getIntroChat);
}

export function introChatOpen(): boolean {
	return state.open;
}

// Whether the chat is on screen to see a new project itself (IntroChat).
let mounted = 0;
export function noteIntroChatMounted(): () => void {
	mounted += 1;
	return () => {
		mounted -= 1;
	};
}
export function introChatMounted(): boolean {
	return mounted > 0;
}

// What the chat does when the person clicks something it outlined (IntroChat).
let highlightClicked: ((target: string) => void) | null = null;
export function setIntroChatHighlightHandler(handler: ((target: string) => void) | null) {
	highlightClicked = handler;
}
export function noteIntroChatHighlightClicked(target: string) {
	if (state.open) highlightClicked?.(target);
}

export function updateIntroChat(patch: Partial<IntroChatState> | ((current: IntroChatState) => Partial<IntroChatState>)) {
	if (!state.open) return;
	state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
	emit();
}

export function appendIntroChatMessage(message: Omit<IntroChatMessage, "id">) {
	updateIntroChat((current) => ({ messages: [...current.messages, { ...message, id: `${current.messages.length}-${message.from}` }] }));
}

let earlierLaunchQuit = (() => {
	try {
		const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as { launch?: unknown } | null;
		if (!stored) return false;
		window.localStorage.removeItem(STORAGE_KEY);
		return stored.launch !== LAUNCH_ID;
	} catch {
		return false;
	}
})();

/**
 * True once, on the first launch after one that quit with the chat open. The
 * chat is shown once per install, so that launch gets Home with Add Project.
 */
export function takeEarlierLaunchQuitIntroChat(): boolean {
	const quit = earlierLaunchQuit;
	earlierLaunchQuit = false;
	return quit;
}

export function openIntroChat(now = Date.now()) {
	state = { ...closed, open: true, openedAt: now };
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ launch: LAUNCH_ID }));
	} catch {
		// A quit mid-chat then reads as a finished chat next launch.
	}
	emit();
}

export function closeIntroChat() {
	if (!state.open) return;
	state = closed;
	try {
		window.localStorage.removeItem(STORAGE_KEY);
	} catch {
		// Nothing to clear.
	}
	emit();
}

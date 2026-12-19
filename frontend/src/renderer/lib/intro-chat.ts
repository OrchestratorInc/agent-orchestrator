import { useSyncExternalStore } from "react";
import { appI18n } from "../i18n/instance";
import { isAnalyticsOptedOut, onAnalyticsOptedOut } from "./analytics-opt-out";
import { writeChatComposerText } from "./chat-drafts";
import { captureRendererEvent } from "./telemetry";

// The chat-first onboarding's chat (components/onboarding/IntroChat.tsx), shown
// on Home after setup for installs in the `chat` variant. Session storage
// restores it on renderer reload. The durable open marker lets a fresh
// window fall back to Add Project once (docs/onboarding.md).

export type IntroChatState = {
	open: boolean;
	openedAt: number;
	/** Messages the person sent, the first one included. */
	messagesSent: number;
	/** The standalone chat the first typed message started; the page shows its real chat from then. */
	sessionId?: string;
	harness?: string;
	/** The first typed message, while its agent starts. */
	starting?: string;
	/** A start whose answer may have been lost. */
	pendingStart?: { text: string; id: string };
};

const STORAGE_KEY = "ao.introChat";

const closed: IntroChatState = { open: false, openedAt: 0, messagesSent: 0 };
let state = (() => {
	try {
		const restored = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "null") as IntroChatState | null;
		return restored?.open ? restored : closed;
	} catch {
		return closed;
	}
})();
const listeners = new Set<() => void>();

function saveOpenChat() {
	try {
		// Session storage survives renderer reloads. Leave the in-flight flag
		// in memory so a reload can retry an unanswered start with the same ID.
		window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, starting: undefined }));
	} catch {
		// The in-memory chat still works.
	}
}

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
	saveOpenChat();
	emit();
}

let earlierLaunchQuit = (() => {
	try {
		if (state.open || window.localStorage.getItem(STORAGE_KEY) === null) return false;
		window.localStorage.removeItem(STORAGE_KEY);
		return true;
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

/** The draft of the chat box before the agent starts (IntroChat). */
export const INTRO_CHAT_DRAFT_ID = "intro-chat";
export const INTRO_CHAT_DRAFT_SCOPE = { sessionId: INTRO_CHAT_DRAFT_ID, incarnation: INTRO_CHAT_DRAFT_ID };

// Keep sends across Home remounts until the transcript confirms acceptance.
const pendingFollowUps = new Set<string>();
const countedFollowUps = new Set<string>();
onAnalyticsOptedOut(() => pendingFollowUps.clear());

export function trackIntroChatFollowUp(sessionId: string | undefined, clientMessageId: string) {
	if (!sessionId || state.sessionId !== sessionId || isAnalyticsOptedOut() || countedFollowUps.has(clientMessageId)) return;
	pendingFollowUps.add(clientMessageId);
}

export function reconcileIntroChatFollowUps(sessionId: string, acceptedIds: ReadonlySet<string>) {
	if (state.sessionId !== sessionId || isAnalyticsOptedOut()) return;
	for (const id of acceptedIds) {
		if (!pendingFollowUps.delete(id)) continue;
		countedFollowUps.add(id);
		const index = state.messagesSent + 1;
		updateIntroChat({ messagesSent: index });
		void captureRendererEvent("ao.onboarding.chat_message_sent", { message_index: index });
	}
}

// The chat is offered once per install. The old key marks installs that landed
// while onboarding was an A/B test, so they are not offered it again.
const OFFERED_KEY = "ao.introChatOffered";
const LEGACY_OFFERED_KEY = "ao.onboardingExperiment";
let offeredThisLaunch = false;

/** True the first time an install lands after setup; records it so later landings get Add Project. */
export function claimIntroChatOffer(): boolean {
	if (offeredThisLaunch) return false;
	try {
		if (window.localStorage.getItem(OFFERED_KEY) !== null || window.localStorage.getItem(LEGACY_OFFERED_KEY) !== null) return false;
	} catch {
		// Unreadable storage: remembered in memory for this launch.
	}
	offeredThisLaunch = true;
	try {
		window.localStorage.setItem(OFFERED_KEY, "1");
	} catch {
		// Kept in memory above for this launch.
	}
	return true;
}

/** Test seam: forget this launch's offer. */
export function resetIntroChatOfferMemory(): void {
	offeredThisLaunch = false;
}

export function openIntroChat(now = Date.now()) {
	pendingFollowUps.clear();
	countedFollowUps.clear();
	state = { ...closed, open: true, openedAt: now };
	saveOpenChat();
	// Once, when the chat opens: an edited question survives Home remounting.
	writeChatComposerText(INTRO_CHAT_DRAFT_SCOPE, appI18n.t("introChat.prefill"));
	try {
		window.localStorage.setItem(STORAGE_KEY, "open");
	} catch {
		// A quit mid-chat then reads as a finished chat next launch.
	}
	emit();
}

export function closeIntroChat() {
	if (!state.open) return;
	state = closed;
	pendingFollowUps.clear();
	countedFollowUps.clear();
	try {
		window.sessionStorage.removeItem(STORAGE_KEY);
		window.localStorage.removeItem(STORAGE_KEY);
	} catch {
		// Nothing to clear.
	}
	emit();
}

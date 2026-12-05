import { useSyncExternalStore } from "react";
import type { ServerConfig } from "../config";
import type { MachineAppearance } from "../machineAppearance";

/*
 * The agent switcher is drawn once, over the whole app (AgentSwitcherLayer in
 * the root layout), not inside the chat that opens it: inside the chat it
 * went with the chat, so a card chosen there could not stay on screen while
 * the agent it opened was pushed under it. A chat asks for it here, and keeps
 * what it shows up to date while it is open.
 */

/** One agent in the switcher: the project's orchestrator, or one of its workers; `current` is the chat it was opened from. */
export type SwitcherAgent = {
	id: string;
	title: string;
	working: boolean;
	needsYou?: boolean;
	orchestrator: boolean;
	current?: boolean;
	summary?: string | null;
	harness?: string | null;
};

export type AgentSwitcherRequest = {
	/** The chat that opened it. */
	owner: string;
	/** The project, over the cards. */
	title: string;
	/** The project's machine and id, for its icon beside the title. */
	project?: { hostId?: string; id: string };
	/** The machine's name, under the orchestrator's title as its chat shows it. */
	hostName?: string;
	/** The machine's glyph, before that name as the chat draws it. */
	hostAppearance?: MachineAppearance;
	agents: readonly SwitcherAgent[];
	config: ServerConfig | null;
	/** Whose conversations these are (the store's machine), keying the cards' previews. */
	machine: string;
	/** Another agent's card was chosen: open its chat. The switcher stays over it until it has drawn. */
	onSelect(agent: SwitcherAgent): void;
	/** New: a new task in this project, opened the same way. */
	onNew?(): void;
};

/**
 * What the switcher shows, and whether it is on screen. A chat hands it over
 * ahead of time (warm): the switcher is drawn then, hidden, so opening it
 * only starts its motion; drawn on the tap, its first frames went to laying
 * out the cards and the zoom jumped to its end.
 */
export type AgentSwitcherState = { request: AgentSwitcherRequest | null; open: boolean };

let state: AgentSwitcherState = { request: null, open: false };
const listeners = new Set<() => void>();

function set(next: AgentSwitcherState) {
	state = next;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

/** Draws the switcher hidden for this chat, ready to open; an open one is left as it is. */
export function warmAgentSwitcher(request: AgentSwitcherRequest): void {
	if (state.open) return;
	if (state.request?.owner === request.owner && state.request === request) return;
	set({ request, open: false });
}

export function openAgentSwitcher(request: AgentSwitcherRequest): void {
	set({ request, open: true });
}

/** What the switcher shows, from the chat that opened it; another chat's update is ignored. */
export function updateAgentSwitcher(owner: string, patch: Partial<Omit<AgentSwitcherRequest, "owner">>): void {
	if (state.request?.owner !== owner) return;
	set({ ...state, request: { ...state.request, ...patch } });
}

/** The switcher has left the screen; it stays drawn, hidden, for the next opening. */
export function finishAgentSwitcher(): void {
	if (state.open) set({ ...state, open: false });
}

/** The chat that opened it is gone (its page popped): the switcher goes with it. */
export function dropAgentSwitcher(owner: string): void {
	if (state.request?.owner === owner) set({ request: null, open: false });
}

export function useAgentSwitcherState(): AgentSwitcherState {
	return useSyncExternalStore(subscribe, () => state, () => state);
}

/*
 * A session page tells the switcher once it has drawn, so the switcher,
 * standing over it after a card was chosen, fades off the chat itself rather
 * than off the page still loading under it.
 */
const shownListeners = new Set<(sessionId: string) => void>();

export function announceSessionShown(sessionId: string): void {
	for (const listener of shownListeners) listener(sessionId);
}

export function onSessionShown(listener: (sessionId: string) => void): () => void {
	shownListeners.add(listener);
	return () => { shownListeners.delete(listener); };
}

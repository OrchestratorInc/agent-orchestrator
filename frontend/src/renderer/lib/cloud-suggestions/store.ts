// The engine's state: the suggestions on screen, the signals they came from,
// and the per-user history. Surfaces read it through the hooks in hooks.ts;
// the host (CloudSuggestionsHost) writes evaluations into it.

import { create } from "zustand";
import { capKey, instanceKey } from "./gates";
import { emptyHistory, loadHistory, loadUserEnabled, LOCAL_SCOPE, OPEN_SUGGESTION_TTL_MS, saveHistory, saveUserEnabled } from "./history";
import type { CloudSuggestion, CloudSuggestionSurface, SignalSnapshot, SuggestionHistory } from "./types";

const DAY_MS = 24 * 60 * 60_000;

export type SuggestionAnswer = "accepted" | "dismissed" | "snoozed";

/** A move started from a suggestion and not settled yet. */
export interface PendingMove {
	key: string;
	suggestion: CloudSuggestion;
	surface: CloudSuggestionSurface | "session_header";
	sessionIds: string[];
	startedAt: number;
}

/** Several sessions moving together (Run N in cloud, Move N). */
export interface BatchMoveRequest {
	sessionIds: string[];
	/** Every session of this project moves instead, the orchestrator first; cloudOrgId when it is in Orchestrator Cloud and moves here. */
	project?: { id: string; name: string; cloudOrgId?: string };
	/** Asked for with `ao session move` or `ao project move`: runs without the dialog, and says how it goes there. */
	cli?: { id: string; cloudOrgId?: string; projectId?: string; waitForSessionId?: string; cancelled?: boolean };
	suggestion?: CloudSuggestion;
	surface: CloudSuggestionSurface | "session_header";
}

export interface CloudSuggestionsState {
	scope: string;
	userEnabled: boolean;
	history: SuggestionHistory;
	/** Shown counts for suggestions about this Mac as a whole; they reset when the app starts. */
	appShown: Record<string, number>;
	visible: CloudSuggestion[];
	signals: SignalSnapshot;
	evaluatedAt: number;
	/**
	 * A suggestion waiting for the user to finish signing in, by instance key,
	 * with what it would move: signing in switches the history scope, which
	 * no longer holds the suggestion.
	 */
	signingIn?: { key: string; surface: CloudSuggestionSurface | "session_header"; startedAt: number; sessionIds?: string[]; suggestion?: CloudSuggestion };
	pendingMove?: PendingMove;
	batchMove?: BatchMoveRequest;
	cliMove?: BatchMoveRequest;

	setScope(scope: string): void;
	setUserEnabled(enabled: boolean): void;
	publish(evaluation: { visible: CloudSuggestion[]; signals: SignalSnapshot; now: number }): void;
	/** Records a suggestion as on screen; true the first time, when it counts against its cap. */
	markShown(suggestion: CloudSuggestion, now: number): boolean;
	/** Records the user's answer and takes the suggestion off screen. */
	answer(suggestion: CloudSuggestion, answer: SuggestionAnswer, now: number, snoozeDays: number): void;
	markRequestsHandled(ids: readonly string[]): void;
	setSigningIn(value: CloudSuggestionsState["signingIn"]): void;
	setPendingMove(value: PendingMove | undefined): void;
	openBatchMove(request: BatchMoveRequest): void;
	closeBatchMove(): void;
	/** Reloads the history another window saved. */
	reloadHistory(): void;
}

function persist(scope: string, history: SuggestionHistory): SuggestionHistory {
	saveHistory(scope, history);
	return history;
}

export const useCloudSuggestionsStore = create<CloudSuggestionsState>((set, get) => ({
	scope: LOCAL_SCOPE,
	userEnabled: loadUserEnabled(),
	history: loadHistory(LOCAL_SCOPE),
	appShown: {},
	visible: [],
	signals: {},
	evaluatedAt: 0,

	setScope(scope) {
		const previous = get();
		if (scope === previous.scope) return;
		// A sign-in started from a suggestion lands as a new scope: it carries on
		// into the move. Any other switch (sign-out, another account) drops it.
		const signingIn = previous.scope === LOCAL_SCOPE ? previous.signingIn : undefined;
		// An open batch move stays: it may be moving sessions now, or be the
		// one whose sign-in panel just signed in, and its rows check again by
		// themselves. Closing it would hide the moves still running.
		set({ scope, history: loadHistory(scope), visible: [], signingIn, pendingMove: undefined });
	},
	setUserEnabled(enabled) {
		saveUserEnabled(enabled);
		set({ userEnabled: enabled });
	},
	publish({ visible, signals, now }) {
		set({ visible, signals, evaluatedAt: now });
	},
	markShown(suggestion, now) {
		const { history, scope, appShown } = get();
		const key = instanceKey(suggestion);
		const existing = history.open[key];
		if (existing && now - existing.openedAt <= OPEN_SUGGESTION_TTL_MS) return false;
		const cap = capKey(suggestion);
		// An open card past its time no longer counts as open (the engine drops
		// it), so it is pruned here and showing it again counts as a new showing.
		const open = Object.fromEntries(Object.entries(history.open).filter(([, entry]) => now - entry.openedAt <= OPEN_SUGGESTION_TTL_MS));
		const next: SuggestionHistory = {
			...history,
			open: { ...open, [key]: { suggestion, openedAt: now } },
			shown: suggestion.subjectSessionId ? { ...history.shown, [cap]: (history.shown[cap] ?? 0) + 1 } : history.shown,
		};
		set({
			history: persist(scope, next),
			appShown: suggestion.subjectSessionId ? appShown : { ...appShown, [cap]: (appShown[cap] ?? 0) + 1 },
		});
		return true;
	},
	answer(suggestion, answer, now, snoozeDays) {
		const { history, scope, visible, signingIn } = get();
		const key = instanceKey(suggestion);
		const open = { ...history.open };
		delete open[key];
		const next: SuggestionHistory = {
			...history,
			open,
			handledRequests: suggestion.requestId && !history.handledRequests.includes(suggestion.requestId) ? [...history.handledRequests, suggestion.requestId] : history.handledRequests,
		};
		if (answer === "snoozed" && snoozeDays > 0) next.snoozedUntil = now + snoozeDays * DAY_MS;
		set({
			history: persist(scope, next),
			visible: visible.filter((candidate) => instanceKey(candidate) !== key),
			signingIn: signingIn?.key === key ? undefined : signingIn,
		});
	},
	markRequestsHandled(ids) {
		const { history, scope } = get();
		const fresh = ids.filter((id) => !history.handledRequests.includes(id));
		if (fresh.length === 0) return;
		set({ history: persist(scope, { ...history, handledRequests: [...history.handledRequests, ...fresh] }) });
	},
	setSigningIn(value) {
		set({ signingIn: value });
	},
	setPendingMove(value) {
		set({ pendingMove: value });
	},
	openBatchMove(request) {
		set({ batchMove: request });
	},
	closeBatchMove() {
		set({ batchMove: undefined });
	},
	reloadHistory() {
		set({ history: loadHistory(get().scope) });
	},
}));

/** Resets the store between tests. */
export function resetCloudSuggestionsStore(): void {
	useCloudSuggestionsStore.setState({
		scope: LOCAL_SCOPE,
		userEnabled: true,
		history: emptyHistory(),
		appShown: {},
		visible: [],
		signals: {},
		evaluatedAt: 0,
		signingIn: undefined,
		pendingMove: undefined,
		batchMove: undefined,
		cliMove: undefined,
	});
}

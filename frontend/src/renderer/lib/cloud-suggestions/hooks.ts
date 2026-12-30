// The hooks surfaces render from. A surface asks for the suggestion meant for
// it (useCloudSuggestion), marks it shown once it is on screen, and wires its
// buttons to the actions here; the engine does the rest.

import { useCallback, useEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { aoBridge } from "../bridge";
import { noteSignInSource } from "../cloud-telemetry";
import { workspaceQueryKey } from "../../hooks/useWorkspaceQuery";
import { useUiStore } from "../../stores/ui-store";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID, isOrchestratorSession, sessionIsActive, type WorkspaceSession, type WorkspaceSummary } from "../../types/workspace";
import { DEFAULT_CLOUD_SUGGESTIONS_CONFIG } from "./config";
import { emitSuggestionEvent } from "./emit";
import { instanceKey, needsSignIn } from "./gates";
import { useCloudSuggestionsStore, type SuggestionAnswer } from "./store";
import type { CloudSuggestion, CloudSuggestionSurface } from "./types";

export type AcceptSurface = CloudSuggestionSurface | "session_header";

/**
 * The suggestion for one place: a surface, and for session surfaces the
 * session it is drawn in. Null when nothing should show there.
 */
export function useCloudSuggestion(surface: CloudSuggestionSurface, subjectSessionId?: string): CloudSuggestion | null {
	return useCloudSuggestionsStore(
		useCallback(
			(state) =>
				state.visible.find(
					(suggestion) => suggestion.surface === surface && (subjectSessionId === undefined || suggestion.subjectSessionId === subjectSessionId),
				) ?? null,
			[surface, subjectSessionId],
		),
	);
}

/** Records the suggestion as shown once it is on screen (the first time only). */
export function useMarkShown(suggestion: CloudSuggestion | null, surface: CloudSuggestionSurface): void {
	const key = suggestion ? instanceKey(suggestion) : "";
	useEffect(() => {
		if (!suggestion) return;
		const store = useCloudSuggestionsStore.getState();
		if (store.markShown(suggestion, Date.now())) emitSuggestionEvent("shown", suggestion, surface, store.signals);
		// Keyed by the instance: a refreshed copy of the same suggestion is not a new showing.
	}, [key, surface]);
}

/** A project worker, on this computer or a remote host, the Move to Orchestrator Cloud flow accepts (standalone sessions never move). */
export function canMoveToCloud(session: WorkspaceSession): boolean {
	return (
		!session.cloud
		&& !session.movedTo
		&& Boolean(session.workspaceId)
		&& session.workspaceId !== STANDALONE_WORKSPACE_ID
		&& !isOrchestratorSession(session)
		&& sessionIsActive(session)
	);
}

/** An orchestrator on this computer that can move to Orchestrator Cloud with its workers. */
export function canMoveOrchestratorToCloud(session: WorkspaceSession): boolean {
	return isOrchestratorSession(session) && !session.cloud && !session.hostId && !session.movedTo && sessionIsActive(session);
}

/** The local sessions behind ids, as the daemon last listed them, that can move. */
export function movableSessions(queryClient: QueryClient, ids: readonly string[]): WorkspaceSession[] {
	const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey) ?? [];
	const byId = new Map<string, WorkspaceSession>();
	for (const workspace of workspaces) {
		if (workspace.kind === CLOUD_PROJECT_KIND || workspace.hostId) continue;
		for (const session of workspace.sessions) byId.set(session.id, session);
	}
	return ids.map((id) => byId.get(id)).filter((session): session is WorkspaceSession => session !== undefined && canMoveToCloud(session));
}

/**
 * Starts the Move to Orchestrator Cloud flow for these sessions: the move
 * dialog for one, the dialog that moves several together for more. Returns
 * how many it opened the flow for.
 */
export function openMoveFlow(queryClient: QueryClient, ids: readonly string[], surface: AcceptSurface, suggestion?: CloudSuggestion): number {
	const sessions = movableSessions(queryClient, ids);
	const store = useCloudSuggestionsStore.getState();
	if (sessions.length === 0) return 0;
	if (sessions.length === 1) {
		useUiStore.getState().openMoveSession(sessions[0]);
		if (suggestion) store.setPendingMove({ key: instanceKey(suggestion), suggestion, surface, sessionIds: [sessions[0].id], startedAt: Date.now() });
		return 1;
	}
	store.openBatchMove({ sessionIds: sessions.map((session) => session.id), suggestion, surface });
	return sessions.length;
}

/**
 * Opens the browser sign-in for a suggestion's Accept. A sign-in that could not
 * start ends the wait at once, so Accept is offered again; one that started
 * ends with its session, or with the host's timeout (CloudSuggestionsHost).
 */
export function startSignIn(key: string, startedAt: number): void {
	void Promise.resolve()
		.then(() => aoBridge.cloud.signIn())
		.catch(() => {
			const current = useCloudSuggestionsStore.getState().signingIn;
			if (current?.key === key && current.startedAt === startedAt) useCloudSuggestionsStore.getState().setSigningIn(undefined);
		});
}

export interface SuggestionActions {
	/** Signs in first when needed, then opens the move flow. */
	accept(): void;
	dismiss(): void;
	snooze(): void;
	/** Waiting for the browser sign-in to finish. */
	signingIn: boolean;
	snoozeDays: number;
}

/** The buttons of a suggestion on one surface. */
export function useSuggestionActions(suggestion: CloudSuggestion | null, surface: CloudSuggestionSurface): SuggestionActions {
	const queryClient = useQueryClient();
	const key = suggestion ? instanceKey(suggestion) : "";
	const signingIn = useCloudSuggestionsStore((state) => state.signingIn?.key === key && key !== "");
	const snoozeDays = useCloudSuggestionsStore((state) => state.signals.config?.snoozeDays ?? DEFAULT_CLOUD_SUGGESTIONS_CONFIG.snoozeDays);

	const answer = useCallback(
		(kind: Exclude<SuggestionAnswer, "accepted">) => {
			if (!suggestion) return;
			const store = useCloudSuggestionsStore.getState();
			emitSuggestionEvent(kind, suggestion, surface, store.signals);
			store.answer(suggestion, kind, Date.now(), store.signals.config?.snoozeDays ?? DEFAULT_CLOUD_SUGGESTIONS_CONFIG.snoozeDays);
		},
		[suggestion, surface],
	);

	const accept = useCallback(() => {
		if (!suggestion) return;
		const store = useCloudSuggestionsStore.getState();
		if (needsSignIn(store.signals)) {
			const startedAt = Date.now();
			const key = instanceKey(suggestion);
			store.setSigningIn({ key, surface, startedAt, sessionIds: [...suggestion.targetSessionIds], suggestion });
			noteSignInSource("cloud_suggestion");
			startSignIn(key, startedAt);
			return;
		}
		openMoveFlow(queryClient, suggestion.targetSessionIds, surface, suggestion);
	}, [queryClient, suggestion, surface]);

	return {
		accept,
		dismiss: useCallback(() => answer("dismissed"), [answer]),
		snooze: useCallback(() => answer("snoozed"), [answer]),
		signingIn,
		snoozeDays,
	};
}

/** The user's switch, for Settings. */
export function useCloudSuggestionsEnabled(): [boolean, (enabled: boolean) => void] {
	const enabled = useCloudSuggestionsStore((state) => state.userEnabled);
	const setEnabled = useCloudSuggestionsStore((state) => state.setUserEnabled);
	return [enabled, setEnabled];
}

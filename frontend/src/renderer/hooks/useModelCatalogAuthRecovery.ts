import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAgentReadinessQuery } from "./useAgentReadinessQuery";
import { invalidateAgentModelCatalogs, type ModelCatalogAuthIssue } from "./useAgentModelsQuery";

const FOCUS_RECHECK_INTERVAL_MS = 5_000;

/**
 * Clears a model-catalog login error on its own once the login is fixed,
 * wherever that happened:
 *
 * - readiness reports the agent signed in again (AO's login terminal, the
 *   Harness settings page, or any other readiness check);
 * - the window regains focus for Claude or while an error is showing, so a
 *   login (or Claude Code renewing its token) done in a terminal shows up.
 *
 * Both re-read the daemon's catalog, which rediscovers models once the
 * agent's credential changed.
 */
export function useModelCatalogAuthRecovery(agentId: string, hostId: string | undefined, issue: ModelCatalogAuthIssue | undefined) {
	const queryClient = useQueryClient();
	const readiness = useAgentReadinessQuery(agentId !== "", hostId);
	const auth = readiness.data?.agents.find((agent) => agent.id === agentId)?.authentication;
	const authState = auth?.state;
	const claude = agentId === "claude-code";
	const identity = claude ? JSON.stringify([auth?.account?.method, auth?.account?.email, auth?.account?.organization]) : "";
	const previous = useRef({ agentId, hostId, authState, identity });
	const lastFocus = useRef<{ agentId: string; hostId?: string; at: number } | undefined>(undefined);

	useEffect(() => {
		const before = previous.current;
		previous.current = { agentId, hostId, authState, identity };
		if (before.agentId !== agentId || before.hostId !== hostId || (before.authState === authState && before.identity === identity)) return;
		if (claude && before.authState && authState) {
			void invalidateAgentModelCatalogs(queryClient, agentId, hostId);
			return;
		}
		const signedIn = authState === "authorized" || authState === "configured";
		if (signedIn && before.authState !== "authorized") void invalidateAgentModelCatalogs(queryClient, agentId, hostId);
	}, [agentId, authState, claude, hostId, identity, queryClient]);

	useEffect(() => {
		if ((!issue && !claude) || agentId === "") return;
		const recheck = () => {
			const now = Date.now();
			const last = lastFocus.current;
			if (last?.agentId === agentId && last.hostId === hostId && now - last.at < FOCUS_RECHECK_INTERVAL_MS) return;
			lastFocus.current = { agentId, hostId, at: now };
			void invalidateAgentModelCatalogs(queryClient, agentId, hostId);
		};
		window.addEventListener("focus", recheck);
		return () => window.removeEventListener("focus", recheck);
	}, [agentId, claude, hostId, issue, queryClient]);
}

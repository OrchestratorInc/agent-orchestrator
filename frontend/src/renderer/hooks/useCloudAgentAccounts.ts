/**
 * The signed-in user's Cloud coding-agent accounts (GET /me/agent-accounts),
 * when the control plane reports agentAccounts: each login or key is an
 * account, the default one runs new sessions, and a live session can move to
 * another of its agent's accounts. The default account is also the agent's
 * /me/providers connection, so every change here refreshes that list too.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { appI18n } from "../i18n";
import { agentLabel } from "../lib/agent-options";
import { CloudCpError, type CloudCpAgentAccount, type CloudCpAgentAccountLimits, type CloudCpClient, type CloudCpUpdateAgentAccountRequest } from "../lib/cloud-cp";
import { cancelAccountLimitsRefresh, useAccountLimitsRefresh } from "./useAccountLimitsRefresh";
import { useCloudCp } from "./useCloudCp";
import { providerConnectionsQueryKey } from "./useProviderConnections";
import { sessionInterfaceTransitionQueryKey } from "./useSessionInterfaceTransition";

export const cloudAgentAccountsQueryKey = ["cloud-agent-accounts"] as const;
const sessionAccountKey = (sessionId: string) => [...cloudAgentAccountsQueryKey, "session", sessionId] as const;

export function useCloudAgentAccounts(enabled = true) {
	const { client, ready } = useCloudCp(enabled);
	return useQuery({
		queryKey: cloudAgentAccountsQueryKey,
		enabled: ready && enabled,
		staleTime: 30_000,
		queryFn: async (): Promise<CloudCpAgentAccount[]> => (await client.listAgentAccounts()).agentAccounts,
	});
}

/**
 * Under the accounts' key, so anything that refreshes the accounts refreshes
 * their limits too, and keyed by control plane and person: readings are one
 * person's, so another sign-in never reads them.
 */
export const cloudAgentAccountLimitsQueryKey = (baseUrl: string, userId: string) =>
	[...cloudAgentAccountsQueryKey, "limits", baseUrl, userId] as const;

/** A control plane that keeps accounts but predates their limits answers without the route. */
async function fetchLimits(client: CloudCpClient, signal: AbortSignal, refresh = false): Promise<CloudCpAgentAccountLimits[] | null> {
	try {
		return (await client.listAgentAccountLimits(refresh ? { refresh: true } : undefined, { signal })).agentAccountLimits;
	} catch (error) {
		if (error instanceof CloudCpError && (error.status === 404 || error.status === 405 || error.status === 501)) return null;
		throw error;
	}
}

/**
 * Each Cloud account's latest plan-usage reading (GET /me/agent-accounts/limits),
 * or null when the control plane does not report limits. Claude's arrives with
 * the account's own sessions; Codex's can also be asked for, which
 * useCloudAgentAccountActions().refreshLimits does.
 */
export function useCloudAgentAccountLimits(enabled = true) {
	const { client, ready, baseUrl, userId } = useCloudCp(enabled);
	return useQuery({
		queryKey: cloudAgentAccountLimitsQueryKey(baseUrl, userId),
		enabled: ready && enabled,
		staleTime: 30_000,
		refetchInterval: 60_000,
		queryFn: ({ signal }) => fetchLimits(client, signal),
	});
}

/** The account a Cloud session's agent runs on. */
export function useCloudSessionAgentAccount(orgId: string | undefined, sessionId: string | undefined) {
	const { client, ready } = useCloudCp(Boolean(orgId && sessionId));
	return useQuery({
		queryKey: sessionAccountKey(sessionId ?? ""),
		enabled: ready && Boolean(orgId && sessionId),
		queryFn: ({ signal }) => client.getSessionAgentAccount(orgId ?? "", sessionId ?? "", { signal }),
	});
}

/** The agents whose live session can move to another account (the control plane's accountSwitchHarnesses). */
export const CLOUD_ACCOUNT_SWITCH_HARNESSES: readonly string[] = ["claude-code", "codex", "cursor"];

/** An account's name: the one the user gave it, else its login's email, else
 * what it is (a setup token reports no identity, nor does an API key). */
export function cloudAgentAccountName(account: Pick<CloudCpAgentAccount, "agent" | "name" | "email" | "credentialType">, t: TFunction): string {
	if (account.name) return account.name;
	if (account.email) return account.email;
	const provider = agentLabel(account.agent);
	return isCloudSubscriptionAccount(account)
		? t("settings.agentAccounts.cloudLoginOf", { provider })
		: t("cloudCredential.method.apiKey", { provider });
}

/** A subscription login, as opposed to an API key: the plan's limits apply. agy's Google sign-in (google_oauth) is one. */
export function isCloudSubscriptionAccount(account: Pick<CloudCpAgentAccount, "credentialType">): boolean {
	return account.credentialType === "oauth_token" || account.credentialType === "auth_json" || account.credentialType === "access_token" ||
		account.credentialType === "google_oauth";
}

/** How long Refresh waits for fresh readings before giving up. */
const CLOUD_LIMITS_REFRESH_TIMEOUT_MS = 30_000;

export function useCloudAgentAccountActions() {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	const reload = (includeLimits: boolean) => Promise.all([
		queryClient.invalidateQueries({
			queryKey: cloudAgentAccountsQueryKey,
			predicate: ({ queryKey }) => queryKey[1] !== "limits" ||
				(includeLimits && queryKey[2] === baseUrl && queryKey[3] === userId),
		}),
		queryClient.invalidateQueries({ queryKey: providerConnectionsQueryKey }),
	]);
	const limitsKey = ready ? cloudAgentAccountLimitsQueryKey(baseUrl, userId) : null;
	const refresh = () => {
		if (limitsKey) cancelAccountLimitsRefresh(queryClient, limitsKey);
		return reload(true);
	};
	const refreshLimits = useAccountLimitsRefresh(
		limitsKey,
		async (signal) => {
			const deadline = new AbortController();
			const timer = setTimeout(() => deadline.abort(new AoError("CLOUD_LIMITS_REFRESH_TIMEOUT", appI18n.t("settings.agentAccounts.problem.refreshSlow", { provider: "AO Cloud" }))), CLOUD_LIMITS_REFRESH_TIMEOUT_MS);
			try {
				return await fetchLimits(client, AbortSignal.any([signal, deadline.signal]), true);
			} finally {
				clearTimeout(timer);
			}
		},
		() => reload(false),
	);
	return {
		refresh,
		refreshLimits: async () => { await refreshLimits(); },
		makeDefault: async (accountId: string) => {
			await client.makeAgentAccountDefault(accountId);
			await refresh();
		},
		update: async (accountId: string, change: CloudCpUpdateAgentAccountRequest) => {
			await client.updateAgentAccount(accountId, change);
			await refresh();
		},
		remove: async (accountId: string) => {
			await client.removeAgentAccount(accountId);
			await refresh();
		},
		/**
		 * Starts the move; the session's interface-transition status shows its
		 * progress. A terminal cannot prove it is idle, so a drain would wait out
		 * its window and fail: as an agent switch does, a terminal whose agent's
		 * latest activity is idle is stopped directly, and a working one drains.
		 */
		switchSession: async (orgId: string, sessionId: string, accountId: string, stopTurn = false, terminal = false) => {
			let interrupt = stopTurn;
			if (!interrupt && terminal) {
				const { session: latest } = await client.getSession(orgId, sessionId);
				interrupt = !["active", "waiting_input", "blocked"].includes(latest.activityState) &&
					latest.status !== "working" && latest.status !== "needs_input";
			}
			const { transition } = await client.switchSessionAgentAccount(orgId, sessionId, {
				accountId,
				...(interrupt ? { policy: "interrupt" as const } : {}),
			});
			await queryClient.invalidateQueries({ queryKey: sessionInterfaceTransitionQueryKey(sessionId, { orgId }) });
			return transition;
		},
		refreshSession: (sessionId: string) => queryClient.invalidateQueries({ queryKey: sessionAccountKey(sessionId) }),
	};
}

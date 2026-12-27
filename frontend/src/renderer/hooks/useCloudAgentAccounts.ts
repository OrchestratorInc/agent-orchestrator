/**
 * The signed-in user's Cloud coding-agent accounts (GET /me/agent-accounts),
 * when the control plane reports agentAccounts: each login or key is an
 * account, the default one runs new sessions, and a live session can move to
 * another of its agent's accounts. The default account is also the agent's
 * /me/providers connection, so every change here refreshes that list too.
 */

import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { appI18n } from "../i18n";
import { agentLabel } from "../lib/agent-options";
import { CloudCpError, type CloudCpAgentAccount, type CloudCpAgentAccountLimits, type CloudCpUpdateAgentAccountRequest, type CloudCpUsageLimitHandoffChange } from "../lib/cloud-cp";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { providerConnectionsKey, providerConnectionsQueryKey } from "./useProviderConnections";

export const cloudAgentAccountsQueryKey = ["cloud-agent-accounts"] as const;
export const cloudAgentAccountsListKey = (baseUrl: string, userId: string) =>
	[...cloudAgentAccountsQueryKey, "list", baseUrl, userId] as const;
export const cloudSessionAccountKey = (baseUrl: string, userId: string, orgId: string, sessionId: string, agent?: string) =>
	[...cloudAgentAccountsQueryKey, "session", baseUrl, userId, orgId, sessionId, agent] as const;

export function useCloudAgentAccounts(enabled = true) {
	const { client, ready, baseUrl, userId } = useCloudCp(enabled, { bindAccount: true });
	return useQuery({
		queryKey: cloudAgentAccountsListKey(baseUrl, userId),
		enabled: ready && enabled,
		staleTime: 30_000,
		refetchOnReconnect: "always",
		queryFn: async ({ signal }): Promise<CloudCpAgentAccount[]> => (await client.listAgentAccounts({ signal })).agentAccounts,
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
function limitsUnsupported(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status === 404 || error.status === 405 || error.status === 501);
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
		queryFn: async ({ signal }): Promise<CloudCpAgentAccountLimits[] | null> => {
			try {
				return (await client.listAgentAccountLimits(undefined, { signal })).agentAccountLimits;
			} catch (error) {
				if (limitsUnsupported(error)) return null;
				throw error;
			}
		},
	});
}

// Under the accounts' key: signing in or out of an agent changes which ones can take over.
export function useCloudUsageLimitHandoff() {
	const { usageLimitHandoff } = useCloudOffering();
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const queryKey = [...cloudAgentAccountsQueryKey, "usage-limit-handoff", baseUrl, userId];
	const setting = useQuery({
		queryKey,
		enabled: ready && usageLimitHandoff,
		staleTime: 30_000,
		queryFn: ({ signal }) => client.getUsageLimitHandoff({ signal }),
	});
	const change = useMutation({
		onMutate: () => queryClient.cancelQueries({ queryKey, exact: true }),
		mutationFn: (input: CloudCpUsageLimitHandoffChange) => client.putUsageLimitHandoff(input),
		onSuccess: (saved) => queryClient.setQueryData(queryKey, saved),
	});
	return {
		setting: ready && usageLimitHandoff ? setting.data : undefined,
		change: change.mutate,
		saving: change.isPending,
		error: change.error?.message,
	};
}

/** The account a Cloud session's agent runs on. */
export function useCloudSessionAgentAccount(orgId: string | undefined, sessionId: string | undefined, agent?: string) {
	const { client, ready, baseUrl, userId } = useCloudCp(Boolean(orgId && sessionId), { bindAccount: true });
	return useQuery({
		queryKey: cloudSessionAccountKey(baseUrl, userId, orgId ?? "", sessionId ?? "", agent),
		refetchOnReconnect: "always",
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

// Only its owner lists an account, so anyone else reads "another account".
export function useCloudAgentAccountLabel() {
	const { t } = useTranslation();
	const accounts = useCloudAgentAccounts().data;
	return (id: string | undefined) => {
		const account = accounts?.find((candidate) => candidate.id === id);
		return account ? cloudAgentAccountName(account, t) : t("chat.anotherAccount");
	};
}

/** A subscription login, as opposed to an API key: the plan's limits apply. agy's Google sign-in (google_oauth) is one. */
export function isCloudSubscriptionAccount(account: Pick<CloudCpAgentAccount, "credentialType">): boolean {
	return account.credentialType === "oauth_token" || account.credentialType === "auth_json" || account.credentialType === "access_token" ||
		account.credentialType === "google_oauth";
}

/** How long Refresh waits for fresh readings before giving up. */
const CLOUD_LIMITS_REFRESH_TIMEOUT_MS = 30_000;

export async function refreshCloudAgentAccounts(queryClient: QueryClient, baseUrl: string, userId: string) {
	const connections = { queryKey: providerConnectionsKey(baseUrl, userId), exact: true };
	const belongsToUser = (key: readonly unknown[]) => key[2] === baseUrl && key[3] === userId;
	await Promise.all([
		queryClient.resetQueries(connections),
		queryClient.cancelQueries({ queryKey: cloudAgentAccountsQueryKey, predicate: ({ queryKey }) => belongsToUser(queryKey) && queryKey[1] !== "limits" })
			.then(() => queryClient.invalidateQueries({ queryKey: cloudAgentAccountsQueryKey, predicate: ({ queryKey }) => belongsToUser(queryKey) }, { cancelRefetch: false })),
	]);
}

export function useCloudAgentAccountActions() {
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const refreshIdentity = useRef<{ baseUrl: string; userId: string } | null>(null);
	useEffect(() => {
		refreshIdentity.current = ready ? { baseUrl, userId } : null;
		return () => { refreshIdentity.current = null; };
	}, [baseUrl, userId, ready]);
	const refresh = () => refreshCloudAgentAccounts(queryClient, baseUrl, userId);
	return {
		refresh,
		/**
		 * Asks for fresh readings where the vendor answers (Codex, agy), then
		 * reloads the accounts and connections. The reload starts even when the
		 * readings fail, and the failure is thrown without waiting for it. The
		 * readings wait is bounded, so a request that never answers cannot leave
		 * the panel busy.
		 */
		refreshLimits: async () => {
			const identity = refreshIdentity.current;
			if (!identity || identity.baseUrl !== baseUrl || identity.userId !== userId) {
				await refresh();
				return;
			}
			const key = cloudAgentAccountLimitsQueryKey(baseUrl, userId);
			let readings: CloudCpAgentAccountLimits[] | null = null;
			let failure: unknown = null;
			const deadline = new AbortController();
			const timer = setTimeout(() => deadline.abort(new AoError("CLOUD_LIMITS_REFRESH_TIMEOUT", appI18n.t("settings.agentAccounts.problem.refreshSlow", { provider: "AO Cloud" }))), CLOUD_LIMITS_REFRESH_TIMEOUT_MS);
			try {
				readings = (await client.listAgentAccountLimits({ refresh: true }, { signal: deadline.signal })).agentAccountLimits;
			} catch (error) {
				if (!limitsUnsupported(error)) failure = error;
			} finally {
				clearTimeout(timer);
			}
			// Sign-out clears these caches; an old request must not recreate them.
			if (refreshIdentity.current !== identity) return;
			if (failure === null) {
				// A poll already in flight must not land after the fresh reading.
				await queryClient.cancelQueries({ queryKey: key, exact: true });
				if (refreshIdentity.current !== identity) return;
				queryClient.setQueryData(key, readings);
			}
			// Everything but the limits reading just written, which is not fetched again.
			const reload = Promise.all([
				queryClient.invalidateQueries({ queryKey: cloudAgentAccountsQueryKey, predicate: (query) => query.queryKey[1] !== "limits" }),
				queryClient.invalidateQueries({ queryKey: providerConnectionsQueryKey }),
			]);
			if (failure !== null) {
				void reload.catch(() => {});
				throw failure;
			}
			await reload;
		},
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
		switchSession: async (orgId: string, sessionId: string, accountId: string, stopTurn = false, terminal = false, signal?: AbortSignal) => {
			let interrupt = stopTurn;
			if (!interrupt && terminal) {
				const { session: latest } = await client.getSession(orgId, sessionId, { signal });
				if (signal?.aborted) return;
				interrupt = !["active", "waiting_input", "blocked"].includes(latest.activityState) &&
					latest.status !== "working" && latest.status !== "needs_input";
			}
			const { transition } = await client.switchSessionAgentAccount(orgId, sessionId, {
				accountId,
				...(interrupt ? { policy: "interrupt" as const } : {}),
			});
			return transition;
		},
		sessionKey: (sessionId: string, orgId: string, agent?: string) => cloudSessionAccountKey(baseUrl, userId, orgId, sessionId, agent),
	};
}

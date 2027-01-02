/**
 * The signed-in user's Cloud coding-agent accounts (GET /me/agent-accounts),
 * when the control plane reports agentAccounts: each login or key is an
 * account, the default one runs new sessions, and a live session can move to
 * another of its agent's accounts. The default account is also the agent's
 * /me/providers connection, so every change here refreshes that list too.
 */

import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { appI18n } from "../i18n";
import { agentLabel } from "../lib/agent-options";
import { CloudCpError, type CloudCpAgentAccount, type CloudCpAgentAccountLimits, type CloudCpClient, type CloudCpUpdateAgentAccountRequest, type CloudCpUsageLimitHandoffChange } from "../lib/cloud-cp";
import { cancelAccountLimitsRefresh, useAccountLimitsRefresh } from "./useAccountLimitsRefresh";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { providerConnectionsKey } from "./useProviderConnections";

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
	const { client, ready, baseUrl, userId } = useCloudCp(enabled, { bindAccount: true });
	return useQuery({
		queryKey: cloudAgentAccountLimitsQueryKey(baseUrl, userId),
		enabled: ready && enabled,
		staleTime: 30_000,
		refetchInterval: 60_000,
		queryFn: ({ signal }) => fetchLimits(client, signal),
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

/** A login whose plan limits Cloud can show: a subscription, or one made inside a session (vm_login), which Settings cannot sign in again. */
export function hasCloudPlanLimits(account: Pick<CloudCpAgentAccount, "credentialType">): boolean {
	return isCloudSubscriptionAccount(account) || (account.credentialType as string) === "vm_login";
}

/** How long Refresh waits for fresh readings before giving up. */
const CLOUD_LIMITS_REFRESH_TIMEOUT_MS = 30_000;

export async function refreshCloudAgentAccounts(queryClient: QueryClient, baseUrl: string, userId: string, includeLimits = true) {
	if (includeLimits) cancelAccountLimitsRefresh(queryClient, cloudAgentAccountLimitsQueryKey(baseUrl, userId));
	const connections = { queryKey: providerConnectionsKey(baseUrl, userId), exact: true };
	const accounts = {
		queryKey: cloudAgentAccountsQueryKey,
		predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
			queryKey[2] === baseUrl && queryKey[3] === userId && (includeLimits || queryKey[1] !== "limits"),
	};
	if (!includeLimits) {
		await Promise.all([
			queryClient.invalidateQueries(accounts),
			queryClient.invalidateQueries(connections),
		]);
		return;
	}
	await Promise.all([
		queryClient.resetQueries(connections),
		queryClient.cancelQueries(accounts).then(() => queryClient.invalidateQueries(accounts, { cancelRefetch: false })),
	]);
}

export function useCloudAgentAccountActions() {
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const refresh = () => refreshCloudAgentAccounts(queryClient, baseUrl, userId);
	const refreshLimits = useAccountLimitsRefresh(
		ready ? cloudAgentAccountLimitsQueryKey(baseUrl, userId) : null,
		async (signal) => {
			const deadline = new AbortController();
			const timer = setTimeout(() => deadline.abort(new AoError("CLOUD_LIMITS_REFRESH_TIMEOUT", appI18n.t("settings.agentAccounts.problem.refreshSlow", { provider: "AO Cloud" }))), CLOUD_LIMITS_REFRESH_TIMEOUT_MS);
			try {
				return await fetchLimits(client, AbortSignal.any([signal, deadline.signal]), true);
			} finally {
				clearTimeout(timer);
			}
		},
		() => refreshCloudAgentAccounts(queryClient, baseUrl, userId, false),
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

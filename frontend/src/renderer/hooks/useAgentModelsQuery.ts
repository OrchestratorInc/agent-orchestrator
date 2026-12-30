import { apiErrorException } from "../lib/api-error-exception";
import { queryOptions, type QueryClient, type QueryFilters } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { foldClaudeAliasDefault } from "../lib/agent-model-choices";
import { cacheAgentModels, clearCachedAgentModels, readCachedAgentModels, withCachedModelUsage } from "../lib/agent-model-cache";
import { modelCatalogScope } from "../lib/cloud-agents";
import { clientForHost } from "../lib/host-clients";
import { LOCAL_HOST } from "../lib/hosts";

export type AgentModelCatalog = components["schemas"]["AgentModelsResponse"];
export type AgentModelEfforts = components["schemas"]["AgentModelEffortsResponse"];

const MODEL_CATALOG_VALIDATION_INTERVAL_MS = 10 * 60 * 1_000;
const MODEL_CATALOG_REFRESH_POLL_MS = 3_000;

/** Whether the daemon is still refreshing this catalog in the background. */
export function isRefreshingCatalog(catalog: Pick<AgentModelCatalog, "refreshState"> | undefined): boolean {
	return catalog?.refreshState === "refreshing" || catalog?.refreshState === "queued";
}

export const agentModelsQueryPrefix = (agentId: string) =>
	["agent-models", agentId] as const;

// Model catalogs are device-wide, so every project shares one query per host and
// agent. `scope` only distinguishes a cloud credential scope (credentialModelScope);
// any other value, including a project id, reads the device catalog.
export const agentModelsQueryKey = (agentId: string, scope: string, hostId?: string) => {
	const catalogScope = modelCatalogScope(scope);
	return hostId ? ["agent-models", hostId, agentId, catalogScope] as const : [...agentModelsQueryPrefix(agentId), catalogScope] as const;
};

async function requestAgentModels(
	agentId: string,
	scope: string,
	mode: "cached" | "refresh" | "revalidate",
	hostId?: string,
	catalogOnly = false,
	signal?: AbortSignal,
): Promise<AgentModelCatalog> {
	const client = hostId ? clientForHost(hostId) : apiClient;
	const path = { agent: agentId };
	const catalogScope = modelCatalogScope(scope);
	const result =
		mode === "cached"
			? await client.GET("/api/v1/agents/{agent}/models", {
					signal,
					params: { path, query: { projectId: catalogScope || undefined, ...(catalogOnly ? { catalogOnly: true } : {}) } },
				})
			: await client.POST("/api/v1/agents/{agent}/models/refresh", {
					signal,
					params: {
						path,
						query: { projectId: catalogScope || undefined, revalidate: mode === "revalidate" || undefined, ...(catalogOnly ? { catalogOnly: true } : {}) },
					},
				});
	signal?.throwIfAborted();
	if (result.error) throw apiErrorException(result.error);
	const catalog = result.data as AgentModelCatalog;
	const normalized = agentId === "claude-code" ? { ...catalog, models: catalog.refreshState === "queued" ? [] : foldClaudeAliasDefault(catalog.models) } : catalog;
	if (mode !== "cached" || catalogOnly) {
		const snapshot = catalogOnly ? withCachedModelUsage(normalized, readCachedAgentModels(agentId, catalogScope, hostId)) : normalized;
		cacheAgentModels(snapshot, agentId, catalogScope, hostId);
	}
	return normalized;
}

export function agentModelsQueryOptions(agentId: string, scope: string, hostId?: string, catalogOnly = false) {
	const catalogScope = modelCatalogScope(scope);
	const key = agentModelsQueryKey(agentId, catalogScope, hostId);
	return queryOptions<AgentModelCatalog>({
		// Both read the shared daemon catalog; only task responses add recency.
		queryKey: catalogOnly ? [...key, "catalog"] as const : key,
		initialData: () => readCachedAgentModels(agentId, catalogScope, hostId),
		initialDataUpdatedAt: 0,
		queryFn: async ({ client, signal }): Promise<AgentModelCatalog> => {
			if (catalogOnly) return requestAgentModels(agentId, catalogScope, "cached", hostId, true, signal);
			const catalogKey = [...key, "catalog"] as const;
			if (!client.getQueryData<AgentModelCatalog>(key)) {
				// Publish the DB catalog before the task response scans session history
				// for recency. Reuse Settings' read only for this exact host and scope.
				const cached = client.getQueryData<AgentModelCatalog>(catalogKey);
				if (cached) client.setQueryData(key, cached);
			}
			// Read the DB even when the UI has a saved snapshot. Deduplicate reads
			// shared with Settings, but never wait for recency to publish the result.
			const beforeDBRead = client.getQueryData<AgentModelCatalog>(key);
			const catalog = await client.fetchQuery({
				queryKey: catalogKey,
				queryFn: ({ signal: catalogSignal }) => requestAgentModels(agentId, catalogScope, "cached", hostId, true, catalogSignal),
				staleTime: 0,
			});
			signal.throwIfAborted();
			// A manual refresh may finish while this older DB read is pending.
			// Preserve that update in both memory and the saved snapshot.
			const afterDBRead = client.getQueryData<AgentModelCatalog>(key);
			if (afterDBRead && afterDBRead !== beforeDBRead) {
				cacheAgentModels(afterDBRead, agentId, catalogScope, hostId);
				return afterDBRead;
			}
			const withUsage = withCachedModelUsage(catalog, client.getQueryData<AgentModelCatalog>(key));
			cacheAgentModels(withUsage, agentId, catalogScope, hostId);
			const published = client.setQueryData(key, withUsage);
			const enriched = await requestAgentModels(agentId, catalogScope, "cached", hostId, false, signal);
			// A background refresh may have published newer models while recency
			// was being read. Keep that catalog rather than restoring the old list.
			const current = client.getQueryData<AgentModelCatalog>(key);
			const latest = current && current !== published ? current : enriched;
			cacheAgentModels(latest, agentId, catalogScope, hostId);
			return latest;
		},
		enabled: agentId !== "",
		// A catalog that carries a warning describes a problem the user may fix
		// outside AO (a login in a terminal), so any remount re-reads it.
		staleTime: (query) => (query.state.data?.warning ? 0 : MODEL_CATALOG_VALIDATION_INTERVAL_MS),
		// The daemon serves its cached catalog at once and refreshes it in the
		// background; re-read it while that runs so the new one appears.
		refetchInterval: (query) => (isRefreshingCatalog(query.state.data) ? MODEL_CATALOG_REFRESH_POLL_MS : false),
	});
}

export type ModelCatalogAuthIssue = "required" | "expired";

// Older or remote daemons predate warningCode; their wording for the same
// conditions is stable enough to recognize.
const AUTH_WARNING_PATTERN = /not signed in|sign in to load|rejected the credential|access token has expired|re-?authenticate|unauthori[sz]ed|\b401\b/i;

/** Whether a catalog warning is an agent login problem the user can fix by logging in. */
export function modelCatalogAuthIssue(catalog: Pick<AgentModelCatalog, "warning" | "warningCode"> | undefined): ModelCatalogAuthIssue | undefined {
	if (catalog?.warningCode === "auth_expired") return "expired";
	if (catalog?.warningCode === "auth_required") return "required";
	if (!catalog?.warningCode && catalog?.warning && AUTH_WARNING_PATTERN.test(catalog.warning)) return "required";
	return undefined;
}

const pendingRefreshes = new Map<string, {
	host: string;
	agentId: string;
	controller: AbortController;
	request: Promise<AgentModelCatalog>;
}>();

function sharedRefresh(agentId: string, scope: string, mode: "refresh" | "revalidate", hostId?: string, catalogOnly = false) {
	const host = hostId || LOCAL_HOST;
	const key = JSON.stringify([host, agentId, modelCatalogScope(scope), mode, catalogOnly]);
	const pending = pendingRefreshes.get(key);
	if (pending) return pending.request;
	const controller = new AbortController();
	const request = requestAgentModels(agentId, scope, mode, hostId, catalogOnly, controller.signal).catch((error: unknown) => {
		// A transport can reject late with its own error after an account switch.
		controller.signal.throwIfAborted();
		throw error;
	}).finally(() => {
		if (pendingRefreshes.get(key)?.request === request) pendingRefreshes.delete(key);
	});
	pendingRefreshes.set(key, { host, agentId, controller, request });
	return request;
}

// A login can change without changing the catalog timestamps. Only a new
// catalog read may start a probe for the new identity, even on a quick A-B-A.
const loginRevisions = new WeakMap<QueryClient, Map<string, number>>();
const loginScope = (agentId: string, hostId?: string) => JSON.stringify([hostId || LOCAL_HOST, agentId]);

export function agentModelLoginRevision(client: QueryClient, agentId: string, hostId?: string) {
	return loginRevisions.get(client)?.get(loginScope(agentId, hostId)) ?? 0;
}

export function agentModelCatalogRevision(client: QueryClient, agentId: string, catalog: AgentModelCatalog | undefined, hostId?: string) {
	const login = agentModelLoginRevision(client, agentId, hostId);
	// Enriching recency must not run a second CLI, but discovery of the
	// same model ID can change the levels it accepts.
	return JSON.stringify([login, catalog?.fetchedAt, catalog?.validatedAt]);
}

export async function invalidateAgentModelCatalogs(queryClient: QueryClient, agentId: string, hostId?: string): Promise<void> {
	const host = hostId || LOCAL_HOST;
	const filters = {
		predicate: ({ queryKey: [root, first, second] }) => {
			if (root !== "agent-models" && root !== "agent-model-revalidation" && root !== "agent-model-efforts") return false;
			if (host !== LOCAL_HOST) return first === host && second === agentId;
			return first === agentId || ((first === "" || first === LOCAL_HOST) && second === agentId);
		},
	} satisfies QueryFilters;
	for (const [key, pending] of pendingRefreshes) {
		if (pending.agentId === agentId && pending.host === host) {
			pendingRefreshes.delete(key);
			pending.controller.abort();
		}
	}
	clearCachedAgentModels(agentId, hostId);
	const revisions = loginRevisions.get(queryClient) ?? new Map<string, number>();
	const identity = loginScope(agentId, hostId);
	revisions.set(identity, (revisions.get(identity) ?? 0) + 1);
	loginRevisions.set(queryClient, revisions);
	const cancelled = queryClient.cancelQueries(filters);
	// Cancellation reverts to the previous credential's data. Clear it before
	// New Task can seed itself from Settings. resetQueries would restore the
	// snapshot captured by initialData when the query was created.
	for (const query of queryClient.getQueryCache().findAll(filters)) {
		query.setState({ data: undefined, dataUpdatedAt: 0, error: null, status: "pending" });
		// Invalidate old probes without refetching the previous login's model.
		if (query.queryKey[0] === "agent-model-efforts") query.invalidate();
	}
	await cancelled;
	await queryClient.invalidateQueries({
		predicate: (query) => query.queryKey[0] !== "agent-model-efforts" && filters.predicate(query),
	}, { cancelRefetch: false });
}

export function refreshAgentModels(agentId: string, scope: string, hostId?: string, catalogOnly = false) {
	return sharedRefresh(agentId, scope, "refresh", hostId, catalogOnly);
}

export function agentModelEffortsQueryKey(agentId: string, scope: string, model: string, hostId?: string) {
	const catalogScope = modelCatalogScope(scope);
	return hostId
		? ["agent-model-efforts", hostId, agentId, catalogScope, model] as const
		: ["agent-model-efforts", agentId, catalogScope, model] as const;
}

async function requestAgentModelEfforts(
	agentId: string,
	scope: string,
	model: string,
	hostId?: string,
	signal?: AbortSignal,
): Promise<AgentModelEfforts> {
	const client = hostId ? clientForHost(hostId) : apiClient;
	const result = await client.GET("/api/v1/agents/{agent}/models/efforts", {
		params: {
			path: { agent: agentId },
			query: { model, projectId: modelCatalogScope(scope) || undefined },
		},
		signal,
	});
	if (result.error) throw apiErrorException(result.error);
	return result.data as AgentModelEfforts;
}

export function agentModelEffortsQueryOptions(agentId: string, scope: string, model: string, revision: string, hostId?: string) {
	const catalogScope = modelCatalogScope(scope);
	return queryOptions<AgentModelEfforts>({
		queryKey: [...agentModelEffortsQueryKey(agentId, catalogScope, model, hostId), model ? revision : ""],
		queryFn: ({ signal }) => requestAgentModelEfforts(agentId, catalogScope, model, hostId, signal),
		enabled: agentId !== "" && model !== "",
		// A probe launches the agent CLI; repeated selections of the same model
		// reuse its answer instead of starting another session.
		staleTime: MODEL_CATALOG_VALIDATION_INTERVAL_MS,
		retry: false,
	});
}

export function revalidateAgentModels(agentId: string, scope: string, hostId?: string) {
	return sharedRefresh(agentId, scope, "revalidate", hostId);
}

import { focusManager, queryOptions, useQueries, useQuery, useQueryClient, type Query, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { appI18n } from "../i18n";
import { cloudModelLabel } from "../lib/agent-model-choices";
import { CLOUD_AGENT_PROVIDERS, CLOUD_CATALOG_HARNESSES } from "../lib/cloud-agents";
import type { CloudCpAgentProvider, CloudCpClient, CloudCpProviderConnection } from "../lib/cloud-cp";
import type { AgentModelCatalog } from "./useAgentModelsQuery";
import { cloudModelCatalogGap, type CloudModelCatalog, type CloudModelCatalogGap } from "../lib/cloud-model-catalog";
import { useCloudCp } from "./useCloudCp";
import { useCloudOrg } from "./useCloudOrg";
import { initialProviderOutageStatus, providerConnectionsOptions, useProviderConnections } from "./useProviderConnections";

/** Every Cloud model list query starts with this. */
export const CLOUD_MODEL_CATALOG_QUERY = "cloud-agent-models";

/** The Cloud model lists of one account and agent, any credential. */
export function cloudModelCatalogQueryPrefix(baseUrl: string, userId: string, orgId: string, agent: string) {
	return [CLOUD_MODEL_CATALOG_QUERY, baseUrl, userId, orgId, agent] as const;
}

/**
 * While Cloud only knows the release list it is learning the account's own
 * from a running session, so the list is read again until it arrives: after
 * this long, then twice as long each time it is still the release list, up to
 * MAX_UNVERIFIED_CATALOG_REFRESH_MS. An account with no session running may
 * not get its list for a long time, and every open picker shares the reads.
 */
export const UNVERIFIED_CATALOG_REFRESH_MS = 15_000;
export const MAX_UNVERIFIED_CATALOG_REFRESH_MS = 5 * 60_000;

/**
 * When a harness page that asks Cloud to list the account's models again on
 * opening (agy) reads the list once more: the listing runs on a session's
 * VM, so its answer lands some seconds after the page's first read.
 */
export const REFRESHED_CATALOG_READS_AFTER_OPEN_MS = [10_000, 30_000] as const;

// The window regaining focus starts the reads of a release list again from
// UNVERIFIED_CATALOG_REFRESH_MS (someone is looking at it now).
let focusEpoch = 0;
focusManager.subscribe((focused) => {
	if (focused) focusEpoch += 1;
});
const unverifiedStreaks = new WeakMap<object, { epoch: number; base: number }>();

function needsCatalogRefresh(agent: unknown, catalog: CloudModelCatalog | undefined) {
	return catalog?.source === "release" || (agent === "cursor" && catalog?.source === "worker" &&
		catalog.models.length === 1 && catalog.models[0].id === "auto");
}

/**
 * How long until a Cloud model list is read again: false once it is the
 * account's own, and a doubling wait for a release or Cursor Auto-only list.
 * Every picker for the same credential shares this schedule.
 */
export function unverifiedCatalogRefreshMs(query: Query<CloudModelCatalog, Error, CloudModelCatalog, readonly unknown[]>): number | false {
	const [, , , , agent] = query.queryKey;
	if (!needsCatalogRefresh(agent, query.state.data)) {
		unverifiedStreaks.delete(query);
		return false;
	}
	const count = query.state.dataUpdateCount + query.state.errorUpdateCount;
	let streak = unverifiedStreaks.get(query);
	if (!streak || streak.epoch !== focusEpoch) {
		// The streak's first read is the one in flight, else the one that gave
		// the list shown.
		streak = { epoch: focusEpoch, base: query.state.fetchStatus === "fetching" ? count : count - 1 };
		unverifiedStreaks.set(query, streak);
	}
	const reads = Math.max(1, count - streak.base);
	return Math.min(UNVERIFIED_CATALOG_REFRESH_MS * 2 ** (reads - 1), MAX_UNVERIFIED_CATALOG_REFRESH_MS);
}

/** The default valid credential an account has connected for an agent. */
function agentConnection(connections: CloudCpProviderConnection[] | undefined, agent: string) {
	return connections?.find(
		(candidate) => candidate.provider === agent && candidate.label === "default" && candidate.validationState === "valid",
	);
}

/**
 * The one query for Cloud's model list of an account and agent: keyed by the
 * credential (a new sign-in asks again), read again on focus, and on the
 * doubling schedule of unverifiedCatalogRefreshMs while it is still the
 * release list.
 */
export function cloudModelCatalogQueryOptions(scope: {
	client: CloudCpClient;
	baseUrl: string;
	userId: string;
	orgId: string;
	agent: string;
	connection: CloudCpProviderConnection | undefined;
	outageAt?: number;
}) {
	const temporary = scope.outageAt !== undefined;
	return queryOptions({
		queryKey: [
			...cloudModelCatalogQueryPrefix(scope.baseUrl, scope.userId, scope.orgId, scope.agent),
			scope.connection?.id ?? "",
			scope.connection?.updatedAt ?? "",
			...(temporary ? ["discovery-failed", String(scope.outageAt)] : []),
		],
		queryFn: ({ signal }): Promise<CloudModelCatalog> =>
			scope.client.listUserAgentModels(scope.orgId, scope.agent as CloudCpAgentProvider, { signal }),
		staleTime: 30_000,
		...(temporary && { gcTime: 0 }),
		// A release list is read again on focus however fresh, which starts its
		// reads again at the shortest wait.
		refetchOnWindowFocus: temporary ? false : (query) => needsCatalogRefresh(scope.agent, query.state.data) ? "always" : true,
		refetchOnReconnect: false,
		refetchInterval: temporary ? false : unverifiedCatalogRefreshMs,
		retry: false,
	});
}

/** Cloud's list for an agent in the shape model pickers take (as this computer's). */
export function cloudCatalogAsAgentCatalog(agent: string, catalog: CloudModelCatalog): AgentModelCatalog {
	return {
		agentId: agent,
		allowCustom: true,
		customModelEntry: "direct",
		fetchedAt: "",
		models: catalog.models.map((item) => ({
			id: item.id,
			label: cloudModelLabel(agent, item),
			isDefault: item.default,
			efforts: item.efforts,
			defaultEffort: item.defaultEffort,
		})),
		selectionMode: "catalog",
		source: "cloud",
		stale: false,
	};
}

export function unavailableCloudModels(agent: string, catalog: CloudModelCatalog): AgentModelCatalog["models"] {
	return (catalog.unavailableModels ?? []).map((item) => ({
		id: item.id,
		label: cloudModelLabel(agent, item),
		isDefault: false,
		unavailableReason: item.description || appI18n.t("settings.models.unavailable"),
	}));
}

/**
 * Query options for any agent's Cloud model list in one organization, in the
 * pickers' catalog shape, for a picker that lists several agents at once.
 * Undefined without an organization (not a Cloud task) or for an agent Cloud
 * lists no models for.
 */
export function useCloudAgentCatalogOptions(orgId: string | undefined, open = false) {
	const { client, baseUrl, userId, ready } = useCloudCp(Boolean(orgId), { bindAccount: true });
	const connections = useProviderConnections(Boolean(orgId));
	const { data, isError } = connections;
	const cache = useQueryClient();
	// Only a missing provider route justifies asking for several catalogs during an outage.
	const outageAt = open && ready && isError && initialProviderOutageStatus(cache, baseUrl, userId, connections) === 404
		? connections.errorUpdatedAt : undefined;
	const retryDiscovery = useCallback(async () => {
		if (!orgId || !ready || data || !isError || outageAt !== undefined) return;
		await cache.prefetchQuery({ ...providerConnectionsOptions(client, baseUrl, userId), retry: false });
	}, [baseUrl, cache, client, data, isError, orgId, outageAt, ready, userId]);
	const wasOpen = useRef(open);
	useEffect(() => {
		if (open && !wasOpen.current) void retryDiscovery();
		wasOpen.current = open;
	}, [open, retryDiscovery]);

	return useCallback((agent: string) => {
		if (!orgId || !(CLOUD_AGENT_PROVIDERS as readonly string[]).includes(agent)) return undefined;
		if (!data && outageAt === undefined) {
			// Hover must never fetch models or reuse a no-default list before discovery.
			const empty: CloudModelCatalog = { models: [] };
			return {
				queryKey: ["cloud-model-discovery", baseUrl, userId, agent],
				initialData: empty,
				staleTime: Infinity,
				retry: false,
				queryFn: async () => {
					await retryDiscovery();
					return empty;
				},
				select: (catalog: CloudModelCatalog): AgentModelCatalog => ({
					...cloudCatalogAsAgentCatalog(agent, catalog),
					refreshState: isError ? "error" : "refreshing",
					refreshError: isError ? appI18n.t("settings.harness.models.loadFailed") : undefined,
				}),
			} as const;
		}
		return {
			...cloudModelCatalogQueryOptions({ client, baseUrl, userId, orgId, agent, connection: agentConnection(data, agent), outageAt }),
			...(!open && { refetchInterval: false as const }),
			select: (catalog: CloudModelCatalog) => {
				const listed = cloudCatalogAsAgentCatalog(agent, catalog);
				return { ...listed, models: [...listed.models, ...unavailableCloudModels(agent, catalog)] };
			},
		};
	}, [baseUrl, client, data, isError, open, orgId, outageAt, retryDiscovery, userId]);
}

/**
 * Loads the model list of every Cloud harness the signed-in person has logged
 * in to, into the one query each picker reads, and keeps it there: right after
 * a harness login (the new credential changes its query key) and when the app
 * starts signed in. The Harness page's Models tab, New Task and the agent
 * switch then list models at once. It only holds the lists: their refresh on
 * focus and while still the release list stays with the pickers showing them.
 */
export function useWarmCloudModelCatalogs(enabled = true): void {
	const { client, baseUrl, userId, ready } = useCloudCp(enabled, { bindAccount: true });
	const { org } = useCloudOrg(enabled);
	const connections = useProviderConnections(enabled);
	const orgId = org?.id;
	useQueries({
		queries: CLOUD_AGENT_PROVIDERS.map((agent) => {
			const connection = agentConnection(connections.data, agent);
			return {
				...cloudModelCatalogQueryOptions({ client, baseUrl, userId, orgId: orgId ?? "", agent, connection }),
				// Only harnesses Cloud keeps a list for: asking for OpenCode's always fails.
				enabled: enabled && ready && Boolean(orgId) && connection !== undefined && CLOUD_CATALOG_HARNESSES.has(agent),
				refetchOnWindowFocus: false,
				refetchInterval: false as const,
				// Nothing renders the lists here, so their arrival re-renders nothing.
				notifyOnChangeProps: [],
			};
		}),
	});
}

export interface CloudModelCatalogState {
	/** The list, once read. */
	catalog: CloudModelCatalog | undefined;
	/** Why there is none, after the control plane answered without one. */
	gap: CloudModelCatalogGap | undefined;
	/** Asked and not answered yet. */
	loading: boolean;
	isFetching: boolean;
	/** The query itself, for a caller that refreshes and reads the answer. */
	query: { isFetching: boolean; refetch: () => Promise<UseQueryResult<CloudModelCatalog> | void> };
}

/**
 * Cloud's model list for an agent, for every place that picks a model for a
 * Cloud task or project: the New Task composer, its agent switch and the cloud
 * project's settings. One query and one freshness rule for all of them: keyed
 * by the account's credential for the agent (a new sign-in asks again), read
 * again on focus, and on a doubling schedule from UNVERIFIED_CATALOG_REFRESH_MS
 * while it is still the release list, so the account's own list shows up soon
 * after Cloud has it without polling forever for an account that has none.
 */
export function useCloudModelCatalog({ orgId, agent, enabled, readAgainAfterMs }: {
	orgId: string | undefined;
	agent: string;
	enabled: boolean;
	/** Reads the list again this long after it is first asked, once per entry. */
	readAgainAfterMs?: readonly number[];
}): CloudModelCatalogState {
	const { client, baseUrl, userId, ready } = useCloudCp(true, { bindAccount: true });
	const cache = useQueryClient();
	const connections = useProviderConnections();
	const supported = (CLOUD_AGENT_PROVIDERS as readonly string[]).includes(agent);
	const active = enabled && supported && Boolean(orgId);
	const connection = agentConnection(connections.data, agent);
	const outageAt = active && ready && connections.isError && initialProviderOutageStatus(cache, baseUrl, userId, connections) !== undefined
		? connections.errorUpdatedAt : undefined;
	const queryEnabled = active && connections.data !== undefined;
	const query = useQuery({
		...cloudModelCatalogQueryOptions({ client, baseUrl, userId, orgId: orgId ?? "", agent, connection, outageAt }),
		enabled: queryEnabled || outageAt !== undefined,
	});
	const { refetch } = query;
	const readAgainKey = readAgainAfterMs?.join(",") ?? "";
	useEffect(() => {
		if (!queryEnabled || !readAgainKey) return;
		const timers = readAgainKey.split(",").map((delay) => setTimeout(() => { void refetch({ cancelRefetch: false }); }, Number(delay)));
		return () => { for (const timer of timers) clearTimeout(timer); };
	}, [queryEnabled, readAgainKey, refetch, baseUrl, userId, orgId, agent, connection?.id, connection?.updatedAt]);
	if (active && connections.data === undefined && outageAt === undefined) {
		return {
			catalog: undefined, gap: connections.isError ? "failed" : undefined,
			loading: !connections.isError, isFetching: connections.isFetching,
			query: { isFetching: connections.isFetching, refetch: async () => { await connections.refetch({ cancelRefetch: false }); } },
		};
	}
	const catalog = active ? query.data : undefined;
	return {
		catalog,
		gap: active && !catalog && query.isError ? cloudModelCatalogGap(query.error) : undefined,
		loading: active && catalog === undefined && !query.isError,
		isFetching: query.isFetching,
		query,
	};
}

/**
 * Has every open Cloud model list of the account and agent read again, after
 * something showed what the account runs (a session's own list).
 */
export async function invalidateCloudModelCatalogs(
	queryClient: QueryClient,
	scope: { baseUrl: string; userId: string; orgId: string; agent: string },
): Promise<void> {
	const queryKey = cloudModelCatalogQueryPrefix(scope.baseUrl, scope.userId, scope.orgId, scope.agent);
	await queryClient.cancelQueries({ queryKey });
	await queryClient.invalidateQueries({ queryKey });
}

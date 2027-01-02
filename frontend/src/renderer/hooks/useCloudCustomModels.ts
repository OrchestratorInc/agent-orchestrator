/**
 * The signed-in user's custom model connections in the active Cloud
 * organization (GET /orgs/{orgId}/custom-model-connections), when its
 * offering.features lists custom-model-endpoints: model APIs the user runs or
 * rents, each with the models it listed and the model IDs added by hand.
 * Every change answers with the connection, which replaces the cached copy.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type {
	CloudCpCreateCustomModelConnectionRequest,
	CloudCpCustomModelConnection,
	CloudCpCustomModelConnectionList,
	CloudCpCustomModelProtocol,
	CloudCpUpdateCustomModelConnectionRequest,
} from "../lib/cloud-cp";
import type { CloudModelCatalog } from "../lib/cloud-model-catalog";
import type { AgentEndpointStatus, SetAgentEndpointRequest } from "./useAgentEndpoint";
import { useCloudCp } from "./useCloudCp";

export const CUSTOM_MODEL_ENDPOINTS_FEATURE = "custom-model-endpoints";
/** The offering feature that says sessions run on saved endpoints (modelConnectionId). */
export const CUSTOM_MODEL_SESSIONS_FEATURE = "custom-model-sessions";
export const cloudCustomModelsQueryKey = ["cloud-custom-model-connections"] as const;

/** A model ID is one word: spaces and commas never belong in it. */
export function cleanCustomModelId(value: string): string {
	return value.replace(/[\s,]+/g, "");
}

/** The models a connection offers: the IDs the user added. What the endpoint
 * lists only suggests IDs to add (customModelSuggestions), since a listed
 * model may be one the key cannot run, or not a chat model at all. */
export function customConnectionModels(connection: CloudCpCustomModelConnection) {
	return connection.manualModels;
}

/** The endpoint's listed models not added yet, suggested as an ID is typed. */
export function customModelSuggestions(connection: CloudCpCustomModelConnection) {
	const added = new Set(connection.manualModels.map((model) => model.id));
	return connection.models.filter((model) => !added.has(model.id));
}

export function useCloudCustomModels(orgId: string | undefined, enabled = true) {
	const { client, ready, baseUrl, userId } = useCloudCp(enabled);
	const queryClient = useQueryClient();
	// The connections are the signed-in user's own, so another user in the same
	// organization never reads them from the cache.
	const queryKey = [...cloudCustomModelsQueryKey, baseUrl, userId, orgId ?? ""] as const;
	const query = useQuery({
		queryKey,
		enabled: ready && enabled && Boolean(orgId),
		staleTime: 30_000,
		queryFn: ({ signal }) => client.listCustomModelConnections(orgId ?? "", { signal }),
	});
	const put = (connection: CloudCpCustomModelConnection) => queryClient.setQueryData<CloudCpCustomModelConnectionList>(queryKey, (list) => list && ({
		...list,
		connections: list.connections.some((item) => item.id === connection.id)
			? list.connections.map((item) => item.id === connection.id ? connection : item)
			: [...list.connections, connection],
	}));
	const org = orgId ?? "";
	return {
		...query,
		create: async (body: CloudCpCreateCustomModelConnectionRequest) => {
			const { connection } = await client.createCustomModelConnection(org, body);
			put(connection);
			return connection;
		},
		update: async (connectionId: string, body: CloudCpUpdateCustomModelConnectionRequest) => {
			const { connection } = await client.updateCustomModelConnection(org, connectionId, body);
			put(connection);
			return connection;
		},
		remove: async (connectionId: string) => {
			await client.deleteCustomModelConnection(org, connectionId);
			await queryClient.cancelQueries({ queryKey, exact: true });
			queryClient.setQueryData<CloudCpCustomModelConnectionList>(queryKey, (list) => list && ({
				...list,
				connections: list.connections.filter((item) => item.id !== connectionId),
				harnessDefaults: list.harnessDefaults.filter((item) => item.connectionId !== connectionId),
			}));
			await queryClient.invalidateQueries({ queryKey });
		},
		refresh: async (connectionId: string) => {
			const { connection } = await client.refreshCustomModelConnection(org, connectionId);
			put(connection);
			return connection;
		},
	};
}

/** The cloud harnesses that take a custom base URL, and the API each speaks. */
export const CLOUD_ENDPOINT_PROTOCOLS: Readonly<Partial<Record<string, CloudCpCustomModelProtocol>>> = {
	"claude-code": "anthropic",
	codex: "openai",
};

/** A harness's own endpoint: the connection named after it, speaking its API. */
export function harnessConnection(connections: readonly CloudCpCustomModelConnection[] | undefined, agentId: string): CloudCpCustomModelConnection | undefined {
	const protocol = CLOUD_ENDPOINT_PROTOCOLS[agentId];
	return protocol ? connections?.find((connection) => connection.name === agentId && connection.protocol === protocol) : undefined;
}

/** A harness's own endpoint when a session can run on it: not blocked, its
 * key not refused, with at least one model, and listing the harness (Codex on
 * an OpenAI endpoint, which the control plane lists without any check). */
export function usableHarnessConnection(connections: readonly CloudCpCustomModelConnection[] | undefined, agentId: string): CloudCpCustomModelConnection | undefined {
	const connection = harnessConnection(connections, agentId);
	return connection && connection.listStatus !== "blocked" && connection.listStatus !== "auth_failed" &&
		connection.harnesses.includes(agentId as never) &&
		customConnectionModels(connection).length > 0
		? connection
		: undefined;
}

/** The harnesses a session can start on through their own endpoint, so a
 * client counts them ready without a login of their own. */
export function endpointReadyHarnesses(connections: readonly CloudCpCustomModelConnection[] | undefined): ReadonlySet<string> {
	return new Set(Object.keys(CLOUD_ENDPOINT_PROTOCOLS).filter((agentId) => usableHarnessConnection(connections, agentId)));
}

/** An endpoint's models as a Cloud model list, for the pickers that read one:
 * its default (else its first model) is the list's default. */
export function customConnectionCatalog(connection: CloudCpCustomModelConnection): CloudModelCatalog {
	const models = customConnectionModels(connection);
	const defaultId = models.some((model) => model.id === connection.defaultModelId) ? connection.defaultModelId : models[0]?.id;
	return {
		source: "worker",
		models: models.map((model) => ({ id: model.id, displayName: model.displayName || model.id, default: model.id === defaultId })),
	};
}

/** The connection as the local endpoint row reads a daemon endpoint. A key the
 * endpoint refused makes it unusable: it needs a new key, as locally. */
export function cloudEndpointStatus(connection: CloudCpCustomModelConnection | undefined): AgentEndpointStatus {
	const refused = connection?.listStatus === "auth_failed";
	return {
		configured: Boolean(connection) && !refused,
		...(refused ? { error: connection?.listError || "The endpoint refused the API key." } : {}),
		...(connection ? { baseUrl: connection.baseUrl } : {}),
		hasApiKey: connection?.hasApiKey ?? false,
		authStyles: [],
		defaultAuthStyle: "bearer",
		supportsModel: true,
		...(connection?.defaultModelId ? { model: connection.defaultModelId } : {}),
		...(connection ? { models: connection.manualModels.map((model) => model.id) } : {}),
	};
}

/** One cloud harness's custom base URL, kept in the control plane as a
 * connection named after the harness. Saving the first one creates it. */
export function useCloudHarnessEndpoint(orgId: string | undefined, agentId: string, enabled = true) {
	const protocol = CLOUD_ENDPOINT_PROTOCOLS[agentId];
	const custom = useCloudCustomModels(orgId, enabled && Boolean(protocol));
	const connection = harnessConnection(custom.data?.connections, agentId);
	return {
		custom,
		protocol,
		connection,
		status: cloudEndpointStatus(connection),
		save: async (body: SetAgentEndpointRequest) => {
			const apiKey = body.apiKey?.trim();
			if (connection) return custom.update(connection.id, { baseUrl: body.baseUrl, ...(apiKey ? { apiKey } : {}) });
			if (!protocol) throw new AoError("CLOUD_ENDPOINT_HARNESS_UNSUPPORTED", "This harness takes no custom base URL in AO Cloud.");
			return custom.create({ name: agentId, baseUrl: body.baseUrl, protocol, authStyle: "auto", ...(apiKey ? { apiKey } : {}) });
		},
		remove: async () => {
			if (connection) await custom.remove(connection.id);
		},
	};
}

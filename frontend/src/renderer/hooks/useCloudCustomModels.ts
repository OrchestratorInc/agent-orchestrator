/**
 * The signed-in user's custom model connections in the active Cloud
 * organization (GET /orgs/{orgId}/custom-model-connections), when its
 * offering.features lists custom-model-endpoints: model APIs the user runs or
 * rents, each with the models it listed and the model IDs added by hand.
 * Every change answers with the connection, which replaces the cached copy.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	CloudCpCreateCustomModelConnectionRequest,
	CloudCpCustomModelCheckResult,
	CloudCpCustomModelConnection,
	CloudCpCustomModelConnectionList,
	CloudCpUpdateCustomModelConnectionRequest,
} from "../lib/cloud-cp";
import { useCloudCp } from "./useCloudCp";

export const CUSTOM_MODEL_ENDPOINTS_FEATURE = "custom-model-endpoints";
export const cloudCustomModelsQueryKey = ["cloud-custom-model-connections"] as const;

/** A model ID is one word: spaces and commas never belong in it. */
export function cleanCustomModelId(value: string): string {
	return value.replace(/[\s,]+/g, "");
}

/** The models a connection offers: the ones it listed, then the ones added by hand. */
export function customConnectionModels(connection: CloudCpCustomModelConnection) {
	const listed = connection.models.map((model) => ({ ...model, manual: false }));
	const seen = new Set(listed.map((model) => model.id));
	return [...listed, ...connection.manualModels.filter((model) => !seen.has(model.id)).map((model) => ({ ...model, manual: true }))];
}

export function useCloudCustomModels(orgId: string | undefined, enabled = true) {
	const { client, ready, baseUrl } = useCloudCp(enabled);
	const queryClient = useQueryClient();
	const queryKey = [...cloudCustomModelsQueryKey, baseUrl, orgId ?? ""] as const;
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
			await queryClient.invalidateQueries({ queryKey });
		},
		refresh: async (connectionId: string) => {
			const { connection } = await client.refreshCustomModelConnection(org, connectionId);
			put(connection);
			return connection;
		},
		/** Asks the endpoint to run the model once; the outcome is recorded on the model. */
		verify: async (connectionId: string, modelId: string): Promise<CloudCpCustomModelCheckResult> => {
			const { connection, result } = await client.verifyCustomModel(org, connectionId, { modelId, probe: "chat" });
			put(connection);
			return result;
		},
	};
}

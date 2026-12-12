import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CloudCpConnector, CloudCpConnectors } from "../lib/cloud-cp/types";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { aoBridge } from "../lib/bridge";
import type { Connector } from "./useConnectors";
import { useCloudCp } from "./useCloudCp";

export const cloudConnectorsQueryKey = ["cloud-connectors"] as const;

export type CloudUnavailableReason = NonNullable<CloudCpConnector["unavailableReason"]>;

const SANDBOX_RUNNERS = new Set(["npx"]);

function localAddress(raw: string | undefined): boolean {
	try {
		const host = new URL(raw ?? "").hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
		return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0" || /^127\./.test(host)
			|| /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host.endsWith(".local");
	} catch {
		return false;
	}
}

export function cloudUnavailableReason(
	connector: Pick<Connector, "key" | "transport" | "url" | "command" | "projectId">,
	cloud?: readonly CloudCpConnector[],
): CloudUnavailableReason | undefined {
	const sent = cloud?.find((one) => one.key === connector.key);
	if (sent) return sent.available ? undefined : (sent.unavailableReason ?? "local_command");
	if (connector.projectId) return "project_scoped";
	if (connector.transport === "stdio") {
		const runner = (connector.command ?? "").split(/[\\/]/).pop() ?? "";
		return SANDBOX_RUNNERS.has(runner) ? undefined : "local_command";
	}
	return localAddress(connector.url) ? "local_address" : undefined;
}

export function useCloudConnectors() {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	const queryKey = [...cloudConnectorsQueryKey, baseUrl, userId];
	const query = useQuery<CloudCpConnectors | null>({
		queryKey,
		enabled: ready,
		staleTime: 30_000,
		retry: false,
		queryFn: async ({ signal }) => {
			try {
				return await client.getMyConnectors({ signal });
			} catch (error) {
				if (error instanceof CloudCpError && (error.status === 404 || error.status === 405)) return null;
				throw error;
			}
		},
	});
	const change = useMutation({
		mutationFn: (on: boolean) => (on ? aoBridge.cloud.syncCloudConnectors() : aoBridge.cloud.stopCloudConnectors()),
		onSuccess: (data) => queryClient.setQueryData(queryKey, data),
	});
	const saved = query.data?.saved === true;
	return {
		ready: ready && query.data !== null && !query.isError,
		supported: query.data !== null,
		saved,
		connectors: query.data?.connectors,
		change,
		resyncIfSaved: () => {
			if (saved && !change.isPending) change.mutate(true);
		},
	};
}

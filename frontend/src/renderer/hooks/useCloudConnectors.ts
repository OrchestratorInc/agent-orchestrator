import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CloudCpConnector, CloudCpConnectors } from "../lib/cloud-cp/types";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { aoBridge } from "../lib/bridge";
import type { Connector } from "./useConnectors";
import { useCloudCp } from "./useCloudCp";
import { useCloudOrg } from "./useCloudOrg";

export const cloudConnectorsQueryKey = ["cloud-connectors"] as const;

/** Prefix of every Cloud session's connectors query (the chat menu): refreshed after a send, stop or resend. */
export const cloudSessionConnectorsQueryPrefix = ["cloud-connectors", "session"] as const;

export const cloudSessionConnectorsQueryKey = (baseUrl: string, userId: string, orgId: string, sessionId: string) =>
	[...cloudSessionConnectorsQueryPrefix, baseUrl, userId, orgId, sessionId] as const;

export type CloudUnavailableReason = NonNullable<CloudCpConnector["unavailableReason"]>;

const SANDBOX_RUNNERS = new Set(["npx"]);

function privateIPv4(parts: number[]): boolean {
	const [a, b] = parts;
	return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function ipv6Groups(host: string): number[] | null {
	const [head, tail, extra] = host.split("::");
	if (extra !== undefined) return null;
	const read = (part: string | undefined) => (part ? part.split(":") : []).flatMap((group) => {
		if (group.includes(".")) {
			const four = group.split(".").map(Number);
			return four.length === 4 && four.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? [(four[0] << 8) | four[1], (four[2] << 8) | four[3]] : [NaN];
		}
		return [/^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : NaN];
	});
	const start = read(head);
	const end = read(tail);
	const missing = 8 - start.length - end.length;
	if (tail === undefined ? missing !== 0 : missing < 1) return null;
	const groups = [...start, ...Array<number>(tail === undefined ? 0 : missing).fill(0), ...end];
	return groups.some(Number.isNaN) ? null : groups;
}

/** Same rule as the control plane's: loopback, private, link-local and unspecified addresses, and local names. */
export function localAddress(raw: string | undefined): boolean {
	let host: string;
	try {
		host = new URL(raw ?? "").hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	} catch {
		return false;
	}
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return privateIPv4(host.split(".").map(Number));
	if (!host.includes(":")) return false;
	const groups = ipv6Groups(host);
	if (!groups) return false;
	if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
		return privateIPv4([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
	}
	const unspecifiedOrLoopback = groups.slice(0, 7).every((group) => group === 0) && groups[7] <= 1;
	return unspecifiedOrLoopback || (groups[0] & 0xfe00) === 0xfc00 || (groups[0] & 0xffc0) === 0xfe80;
}

export function cloudUnavailableReason(
	connector: Pick<Connector, "key" | "transport" | "url" | "command" | "projectId" | "auth" | "signedIn"> &
		Partial<Pick<Connector, "projectIds" | "excludedProjectIds" | "envKeys">>,
	cloud?: readonly CloudCpConnector[],
): CloudUnavailableReason | undefined {
	const sent = cloud?.find((one) => one.key === connector.key);
	if (sent) return sent.available ? undefined : (sent.unavailableReason ?? "local_command");
	if (connector.projectId || connector.projectIds?.length || connector.excludedProjectIds?.length) return "project_scoped";
	if (connector.transport === "stdio") {
		const runner = (connector.command ?? "").split(/[\\/]/).pop() ?? "";
		if (!SANDBOX_RUNNERS.has(runner)) return "local_command";
		return connector.envKeys?.length ? "command_values" : undefined;
	}
	if (localAddress(connector.url)) return "local_address";
	return connector.auth === "oauth" && !connector.signedIn ? "signin_missing" : undefined;
}

export function useCloudConnectors() {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const { org } = useCloudOrg();
	const orgId = org?.id ?? "";
	const queryClient = useQueryClient();
	const queryKey = [...cloudConnectorsQueryKey, baseUrl, userId, orgId];
	const sendingKey = [...queryKey, "sending"];
	const enabled = ready && orgId !== "";
	const query = useQuery<CloudCpConnectors | null>({
		queryKey,
		enabled,
		staleTime: 30_000,
		retry: false,
		queryFn: async ({ signal }) => {
			try {
				return await client.getMyConnectors(orgId, { signal });
			} catch (error) {
				if (error instanceof CloudCpError && (error.status === 404 || error.status === 405)) return null;
				throw error;
			}
		},
	});
	// Whether this desktop sends to this account and org: kept in main, so another desktop's upload never turns it on.
	const sending = useQuery({
		queryKey: sendingKey,
		enabled,
		retry: false,
		queryFn: () => aoBridge.cloud.cloudConnectorsStatus(orgId),
		// Main retries an owed removal in the background; re-read its local state so the switch clears once Cloud
		// confirms. A local IPC read, no network.
		refetchInterval: (state) => (state.state.data?.removalPending ? 30_000 : false),
	});
	const change = useMutation({
		mutationFn: (on: boolean) => (on ? aoBridge.cloud.syncCloudConnectors(orgId) : aoBridge.cloud.stopCloudConnectors(orgId)),
		onSuccess: (data, on) => {
			queryClient.setQueryData(queryKey, data);
			queryClient.setQueryData(sendingKey, { sending: on, removalPending: false });
			void queryClient.invalidateQueries({ queryKey: cloudSessionConnectorsQueryPrefix });
		},
		onError: () => void queryClient.invalidateQueries({ queryKey: sendingKey }),
	});
	const on = sending.data?.sending === true;
	// Cloud has not confirmed removing the connectors: main retries in the background, and turning the switch
	// off again retries now.
	const removalPending = sending.data?.removalPending === true;
	return {
		ready: enabled && query.data != null && !query.isError && sending.isSuccess,
		supported: query.data !== null,
		sending: on,
		removalPending,
		connectors: query.data?.connectors,
		change,
		/**
		 * After a local connector changed: main resends to every org this desktop sends to (not only the active
		 * one), after any upload in flight, and does nothing when it sends to none.
		 */
		resync: () => {
			const refresh = () => Promise.all([
				queryClient.invalidateQueries({ queryKey }),
				queryClient.invalidateQueries({ queryKey: cloudSessionConnectorsQueryPrefix }),
			]);
			void aoBridge.cloud.resyncCloudConnectors()
				// A failure for one org can follow uploads that reached others, so refresh then too; main keeps
				// retrying the failed org.
				.then((changed) => (changed ? refresh() : undefined), () => refresh())
				.catch(() => undefined)
				// A resync may have retried an owed removal without uploading anything: re-read the switch state.
				.finally(() => void queryClient.invalidateQueries({ queryKey: sendingKey }));
		},
	};
}

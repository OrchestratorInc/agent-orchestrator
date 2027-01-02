import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CloudCpConnector, CloudCpConnectors } from "../lib/cloud-cp/types";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { aoBridge } from "../lib/bridge";
import type { Connector } from "./useConnectors";
import { useCloudCp } from "./useCloudCp";
import { selectActiveOrganization } from "../lib/cloud-offering";

export const cloudConnectorsQueryKey = ["cloud-connectors"] as const;

export const cloudSessionConnectorsQueryPrefix = ["cloud-connectors", "session"] as const;

export const cloudSessionConnectorsQueryKey = (baseUrl: string, userId: string, orgId: string, sessionId: string) =>
	[...cloudSessionConnectorsQueryPrefix, baseUrl, userId, orgId, sessionId] as const;

export type CloudUnavailableReason = NonNullable<CloudCpConnector["unavailableReason"]>;

function privateIPv4(parts: number[]): boolean {
	const [a, b] = parts;
	return a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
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

export function localAddress(raw: string | undefined): boolean {
	let host: string;
	try {
		host = new URL(raw ?? "").hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	} catch {
		return false;
	}
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return privateIPv4(host.split(".").map(Number));
	if (!host.includes(":")) return !host.includes(".");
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
		Partial<Pick<Connector, "projectIds" | "excludedProjectIds" | "envKeys" | "status">>,
	cloud?: readonly CloudCpConnector[],
): CloudUnavailableReason | undefined {
	const sent = cloud?.find((one) => one.key === connector.key);
	if (sent) return sent.available ? undefined : (sent.unavailableReason ?? "local_command");
	if (connector.projectId || connector.projectIds?.length || connector.excludedProjectIds?.length) return "project_scoped";
	if (connector.transport === "stdio") return "local_command";
	if (!connector.url?.startsWith("https://") || localAddress(connector.url)) return "local_address";
	return connector.auth === "oauth" && !connector.signedIn && connector.status !== "connected" ? "signin_missing" : undefined;
}

export function useCloudConnectors() {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const membership = useQuery({
		queryKey: [...cloudConnectorsQueryKey, "organization", baseUrl, userId],
		enabled: ready && !!userId,
		refetchInterval: 30_000,
		retry: false,
		queryFn: async () => {
			const { organizations, activeOrganizationId } = await client.me();
			return { organizations, activeOrganizationId };
		},
	});
	const organizations = membership.data?.organizations ?? [];
	const org = selectActiveOrganization(organizations, membership.data?.activeOrganizationId);
	const orgId = org?.id ?? "";
	const queryClient = useQueryClient();
	const queryKey = [...cloudConnectorsQueryKey, baseUrl, userId, orgId];
	const sendingKey = [...queryKey, "sending"];
	const scope = { orgId, baseUrl, userId };
	const enabled = ready && !!orgId && !!userId;
	const query = useQuery<CloudCpConnectors | null>({
		queryKey,
		enabled,
		refetchInterval: 30_000,
		retry: false,
		queryFn: async ({ signal }) => {
			try {
				const value = await client.getMyConnectors(orgId, { signal });
				return value?.accountId === userId && value.revision ? value : null;
			} catch (error) {
				if (error instanceof CloudCpError && (error.status === 404 || error.status === 405 || error.status === 501)) return null;
				throw error;
			}
		},
	});
	const sending = useQuery({
		queryKey: sendingKey,
		enabled: ready && !!userId && !membership.isPending,
		retry: false,
		queryFn: () => aoBridge.cloud.cloudConnectorsStatus(scope),
		refetchInterval: 30_000,
	});
	const refresh = () => queryClient.invalidateQueries({ queryKey: cloudConnectorsQueryKey });
	const change = useMutation({
		mutationKey: queryKey,
		mutationFn: (on: boolean) => on ? aoBridge.cloud.syncCloudConnectors(scope) : aoBridge.cloud.stopCloudConnectors(scope),
		onSettled: refresh,
	});
	const stopOther = useMutation({
		mutationKey: [...queryKey, "stop-other"],
		mutationFn: (id: string) => aoBridge.cloud.stopCloudConnectors({ baseUrl, userId, orgId: id }),
		onSettled: refresh,
	});
	const otherWorkspaces = ready ? (sending.data?.otherWorkspaces ?? []).map(workspace => ({
		...workspace,
		name: organizations.find(item => item.id === workspace.orgId)?.displayName || workspace.orgId,
	})) : [];
	const differentSync = query.isSuccess && !!query.data && query.data.syncId !== sending.data?.syncId;
	const superseded = differentSync && query.data?.revision !== sending.data?.initialRevision;
	const on = sending.data?.sending === true;
	const uploadPending = on && differentSync && !superseded;
	const removalPending = sending.data?.removalPending === true;
	const recovered = sending.isSuccess && query.isSuccess && !!query.data && !removalPending &&
		(change.variables ? on && !differentSync : !on);
	const remoteLease = query.data?.saved === true && !query.data.leaseExpired;
	return {
		visible: enabled || otherWorkspaces.length > 0,
		otherWorkspaces,
		stopOther,
		hasActiveWorkspace: enabled,
		workspace: org?.displayName,
		ready: enabled && query.data != null && !query.isError && sending.isSuccess,
		unsupported: query.data === null,
		stopNotSaved: sending.data?.stopNotSaved,
		failed: query.isError || sending.isError || (change.isError && !recovered) || sending.data?.failed,
		revoked: (!on || superseded) && query.data?.saved === false && !!query.data.updatedAt,
		otherDesktop: !removalPending && (!on || superseded) && remoteLease,
		sending: on,
		uploadPending,
		removalPending,
		connectors: differentSync ? undefined : query.data?.connectors,
		change,
		resync: () => { void aoBridge.cloud.resyncCloudConnectors().then(refresh, refresh); },
	};
}

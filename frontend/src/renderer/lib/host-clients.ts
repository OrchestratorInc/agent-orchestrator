import createClient from "openapi-fetch";
import type { paths } from "../../api/schema";
import { apiClient, reportingFetch } from "./api-client";
import { markApiError, withApiErrorOwnership } from "./reported-errors";
import { LOCAL_HOST, type HostId } from "./hosts";

type ConnectedHost = { hostId: HostId; label: string; url: string; base: string };
const hosts = new Map<HostId, ConnectedHost>();
const clients = new Map<HostId, ReturnType<typeof createClient<paths>>>();
const listeners = new Set<() => void>();
let snapshot: HostId[] = [];

function publish(): void {
	snapshot = [...hosts.keys()];
	for (const listener of listeners) listener();
}

export function connectedHosts(): HostId[] {
	return snapshot;
}

export function subscribeConnectedHosts(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function baseUrlForHost(hostId: HostId): string | undefined {
	return hosts.get(hostId)?.base;
}

export function connectedHost(hostId: HostId): Readonly<ConnectedHost> | undefined {
	return hosts.get(hostId);
}

export function isQuickTunnelHost(hostId: HostId): boolean {
	const url = hosts.get(hostId)?.url;
	return Boolean(url && new URL(url).hostname.endsWith(".trycloudflare.com"));
}

export function labelForHost(hostId: HostId): string | undefined {
	return hosts.get(hostId)?.label;
}

export function clientForHost(hostId: HostId) {
	if (hostId === LOCAL_HOST) throw new Error("local is not a remote host");
	const host = hosts.get(hostId);
	if (!host) {
		const error = new Error(`Host ${hostId} is not connected`);
		markApiError(error);
		throw error;
	}
	let client = clients.get(hostId);
	if (!client) {
		client = withApiErrorOwnership(createClient<paths>({ baseUrl: host.base, fetch: reportingFetch }));
		clients.set(hostId, client);
	}
	return client;
}

/** Resolve the daemon that owns a session at the point a request is made. */
export function clientForSessionHost(hostId?: HostId) {
	return hostId && hostId !== LOCAL_HOST ? clientForHost(hostId) : apiClient;
}

export async function connectHost(_url: string, _hostId?: HostId, _shouldAdopt?: () => boolean): Promise<ConnectedHost> { throw new Error("Remote hosts are unavailable."); }

export async function disconnectHost(hostId: HostId): Promise<void> {
	const host = hosts.get(hostId);
	if (!host) return;
	hosts.delete(hostId);
	clients.delete(hostId);
	publish();

}

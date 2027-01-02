import createClient from "openapi-fetch";
import type { paths } from "../../api/schema";
import { aoBridge } from "./bridge";
import { apiClient, reportingFetch } from "./api-client";
import { markApiError, withApiErrorOwnership } from "./reported-errors";
import { cloudDaemonBaseUrl, cloudDaemonClient, type CloudDaemonReader } from "./cloud-cp/daemon-client";
import { cloudHostOrg, LOCAL_HOST, type HostId } from "./hosts";

type ConnectedHost = { hostId: HostId; label: string; url: string; base: string; missedCheck?: true };
const hosts = new Map<HostId, ConnectedHost>();
const clients = new Map<HostId, ReturnType<typeof createClient<paths>>>();
const listeners = new Set<() => void>();
let snapshot: HostId[] = [];
let shownLabels: ReadonlyMap<HostId, string> = new Map();
const connectedLabels = new Map<HostId, string>();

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
	const orgId = cloudHostOrg(hostId);
	return orgId ? cloudDaemonBaseUrl(orgId) : hosts.get(hostId)?.base;
}

export function connectedHost(hostId: HostId): Readonly<ConnectedHost> | undefined {
	return hosts.get(hostId);
}

export function isQuickTunnelHost(hostId: HostId): boolean {
	const url = hosts.get(hostId)?.url;
	return Boolean(url && new URL(url).hostname.endsWith(".trycloudflare.com"));
}

export function labelForHost(hostId: HostId): string | undefined {
	return shownLabels.get(hostId) ?? hosts.get(hostId)?.label;
}

/** Names machines show while their renames are out, by host id. */
export function shownHostLabels(): ReadonlyMap<HostId, string> {
	return shownLabels;
}

/** Shows `label` for the machine at once, or its saved name again without one. */
export function showHostLabel(hostId: HostId, label?: string): void {
	if (shownLabels.get(hostId) === label) return;
	const next = new Map(shownLabels);
	if (label === undefined) next.delete(hostId);
	else next.set(hostId, label);
	shownLabels = next;
	const host = hosts.get(hostId);
	if (host) hosts.set(hostId, { ...host, label: label ?? connectedLabels.get(hostId) ?? host.label });
	publish();
}

/** Takes the machine's saved name as its connection's own, ending any name shown while a rename was out. */
export function adoptHostLabel(hostId: HostId, label: string): void {
	if (hosts.has(hostId)) connectedLabels.set(hostId, label);
	showHostLabel(hostId);
}

export function backgroundCIClient(hostId?: HostId) {
	if (cloudHostOrg(hostId) !== undefined) throw new Error("Background CI is unavailable on Orchestrator Cloud");
	return clientForSessionHost(hostId);
}

export function clientForHost(hostId: HostId, reader?: CloudDaemonReader) {
	if (hostId === LOCAL_HOST) throw new Error("local is not a remote host");
	const orgId = cloudHostOrg(hostId);
	const cloud = orgId ? cloudDaemonClient(orgId, reader) : undefined;
	if (cloud) return cloud;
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
export function clientForSessionHost(hostId?: HostId, reader?: CloudDaemonReader) {
	return hostId && hostId !== LOCAL_HOST ? clientForHost(hostId, reader) : apiClient;
}

export async function connectHost(url: string, hostId?: HostId, shouldAdopt: () => boolean = () => true): Promise<ConnectedHost> {
	const host = await aoBridge.remotes.connect(url, hostId);
	if ("failure" in host) throw new Error(host.failure);
	if (!shouldAdopt()) return host;
	let replaced = false;
	for (const [oldId, oldHost] of hosts) {
		if (oldId !== host.hostId && oldHost.url === host.url) {
			hosts.delete(oldId);
			clients.delete(oldId);
			connectedLabels.delete(oldId);
			replaced = true;
		}
	}
	const previous = hosts.get(host.hostId);
	if (previous?.base !== host.base) clients.delete(host.hostId);
	connectedLabels.set(host.hostId, host.label);
	const shown = shownLabels.get(host.hostId);
	hosts.set(host.hostId, shown === undefined ? host : { ...host, label: shown });
	if (replaced || !previous || previous.base !== host.base || previous.label !== host.label || previous.url !== host.url) publish();
	return host;
}

export async function disconnectHost(hostId: HostId): Promise<void> {
	const host = hosts.get(hostId);
	if (!host) return;
	hosts.delete(hostId);
	clients.delete(hostId);
	connectedLabels.delete(hostId);
	publish();
	await aoBridge.remotes.disconnect(host.url);
}

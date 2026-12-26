import { isLoopbackHostname } from "./config";
import { isRecord } from "./http";

export type Machine = { hostId: string; label: string; url: string; token: string };
export type MachineView = Omit<Machine, "token">;
export type MachineHealth = "online" | "unauthorized" | "offline" | "not-a-daemon" | "incompatible" | "private" | "identity-changed";

const PROBE_TIMEOUT_MS = 8_000;
const HOST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DAEMON_SERVICE = "agent-orchestrator-daemon";

export function isMachineId(value: unknown): value is string {
	return typeof value === "string" && HOST_ID.test(value) && value !== "local";
}

export function readMachines(body: unknown): Machine[] {
	const hosts = isRecord(body) && Array.isArray(body.hosts) ? body.hosts : [];
	return hosts.flatMap((host: unknown) =>
		isRecord(host) && isMachineId(host.hostId) && typeof host.url === "string" && typeof host.token === "string" && host.token !== ""
			? [{ hostId: host.hostId, label: typeof host.label === "string" ? host.label : host.hostId, url: host.url, token: host.token }]
			: []);
}

export function machineView({ hostId, label, url }: Machine): MachineView {
	return { hostId, label, url };
}

const NETWORK_NAME = /(?:^|\.)(?:local|localhost|internal|lan|home|corp|home\.arpa)$/i;

/**
 * The machine's address if this gateway may dial it: a public https name. A
 * credential never leaves over plain http, and a bare IP or a name on the
 * person's own network means nothing from here.
 */
export function machineOrigin(raw: string, allowInsecure: boolean): string | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.username || url.password || url.search || url.hash) return null;
	const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
	if (allowInsecure && isLoopbackHostname(url.hostname)) return base;
	if (url.protocol !== "https:") return null;
	const isAddress = url.hostname.startsWith("[") || /^[\d.]+$/.test(url.hostname);
	if (isAddress || !url.hostname.includes(".") || NETWORK_NAME.test(url.hostname)) return null;
	return base;
}

export function machineHeaders(machine: Pick<Machine, "hostId" | "token">): Record<string, string> {
	return { authorization: `Bearer ${machine.token}`, "x-ao-expected-host-id": machine.hostId };
}

type Identity = { hostId: string } | { failure: MachineHealth };

/** The only request a machine gets before a credential does: it must first say it is the expected one. */
export async function identify(origin: string, fetchImpl: typeof fetch): Promise<Identity> {
	try {
		const response = await fetchImpl(`${origin}/api/v1/identity`, { redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
		if (!response.ok) {
			await response.body?.cancel();
			return { failure: "offline" };
		}
		const body: unknown = await response.json().catch(() => null);
		if (!isRecord(body) || !isMachineId(body.hostId)) return { failure: "not-a-daemon" };
		return body.apiVersion === 1 ? { hostId: body.hostId } : { failure: "incompatible" };
	} catch {
		return { failure: "offline" };
	}
}

export async function verifyMachine(machine: Machine, allowInsecure: boolean, fetchImpl: typeof fetch): Promise<MachineHealth> {
	const origin = machineOrigin(machine.url, allowInsecure);
	if (!origin) return "private";
	const identity = await identify(origin, fetchImpl);
	if ("failure" in identity) return identity.failure;
	return identity.hostId === machine.hostId ? "online" : "identity-changed";
}

export async function probeMachine(machine: Machine, allowInsecure: boolean, fetchImpl: typeof fetch): Promise<MachineHealth> {
	const verified = await verifyMachine(machine, allowInsecure, fetchImpl);
	if (verified !== "online") return verified;
	try {
		const response = await fetchImpl(`${machineOrigin(machine.url, allowInsecure)}/healthz`, {
			redirect: "manual",
			headers: machineHeaders(machine),
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		const body: unknown = await response.json().catch(() => null);
		if (response.status === 401 || response.status === 403) return "unauthorized";
		if (!response.ok) return "offline";
		return isRecord(body) && body.service === DAEMON_SERVICE ? "online" : "not-a-daemon";
	} catch {
		return "offline";
	}
}

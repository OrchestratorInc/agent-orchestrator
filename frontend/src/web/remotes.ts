import type { AoBridge } from "../preload";
import type { HostUpdateView, RemoteHealth } from "../main/remote-request";
import { gatewayRequest } from "./gateway";
import { AoError } from "../../../packages/shared/telemetry/ao-error";

type Host = { hostId: string; label: string; url: string };
type ConnectionStatus = RemoteHealth | "private" | "identity-changed" | "unavailable" | "unknown" | "signed-out";
type Connection = { status: "online"; host: Host } | { status: Exclude<ConnectionStatus, "online"> };

const PREVIEW_REUSE_MS = 6 * 60 * 60 * 1000;
const LIST_REUSE_MS = 1_000;
const PREVIEW_BATCH = 200;
const RENDER = /^\/api\/v1\/sessions\/([^/?#]+)\/renders\/[^/?#]+$/;

function connectionError(label: string, status: Exclude<ConnectionStatus, "online">): Error {
	switch (status) {
		case "offline":
		case "not-a-daemon":
			return new AoError("REMOTE_HOST_OFFLINE", `host ${label} is offline`);
		case "unauthorized":
		case "incompatible":
			return new AoError("REMOTE_HOST_REFUSED", `host ${label} is ${status}`);
		case "private":
			return new AoError("REMOTE_HOST_PRIVATE_ADDRESS", `${label} has an address that only works on its own network. Turn on remote access on that machine to reach it from the web.`);
		case "identity-changed":
			return new AoError("REMOTE_HOST_IDENTITY_CHANGED", `Another machine now answers at the address saved for ${label}. Add it again with its password.`);
		case "unknown":
			return new AoError("REMOTE_HOST_UNKNOWN", `${label} is no longer on your account.`);
		default:
			return new AoError("CLOUD_UNAVAILABLE", "Orchestrator Cloud is unavailable. Try again.");
	}
}

function parseHostUpdate(body: unknown): HostUpdateView | null {
	const value = body as Partial<HostUpdateView> | null;
	if (typeof value?.version !== "string" || typeof value.supported !== "boolean" || !value.state) return null;
	return value as HostUpdateView;
}

/** The desktop's remotes bridge over this origin: the gateway holds each machine's credential. */
export function createRemotesBridge(): Partial<AoBridge["remotes"]> {
	let hosts: Host[] = [];
	let reading: { at: number; hosts: Promise<Host[]> } | undefined;
	const previews = new Map<string, { at: number; base: string }>();

	function list(): Promise<Host[]> {
		if (reading && Date.now() - reading.at < LIST_REUSE_MS) return reading.hosts;
		const next = gatewayRequest<{ hosts: Host[] }>("/machines").then((body) => (hosts = body.hosts));
		reading = { at: Date.now(), hosts: next };
		return next;
	}

	const byUrl = (url: string): Host => {
		const host = hosts.find((candidate) => candidate.url === url);
		if (!host) throw new AoError("REMOTE_HOST_UNKNOWN", "Host does not belong to this account.");
		return host;
	};
	const machineUrl = (hostId: string) => `${location.origin}/host/${encodeURIComponent(hostId)}`;
	const updateUrl = (url: string) => `${machineUrl(byUrl(url).hostId)}/api/v1/remote-host/update`;

	async function pair(input: { label: string; url: string; password: string; expectedHostId?: string }): Promise<RemoteHealth> {
		const result = await gatewayRequest<Connection>("/machines", { method: "POST", body: input });
		reading = undefined;
		if (result.status === "online" || result.status === "offline" || result.status === "unauthorized" || result.status === "not-a-daemon" || result.status === "incompatible") return result.status;
		throw connectionError(input.label, result.status);
	}

	async function rename(url: string, label: string): Promise<boolean> {
		await gatewayRequest(`/machines/${encodeURIComponent(byUrl(url).hostId)}`, { method: "PATCH", body: { label } });
		reading = undefined;
		return true;
	}

	async function previewBases(hostId: string, sessionIds: string[]): Promise<Map<string, string>> {
		const key = (sessionId: string) => `${hostId} ${sessionId}`;
		const wanted = [...new Set(sessionIds)];
		const missing = wanted.filter((id) => Date.now() - (previews.get(key(id))?.at ?? 0) > PREVIEW_REUSE_MS);
		for (let start = 0; start < missing.length; start += PREVIEW_BATCH) {
			const { bases } = await gatewayRequest<{ bases: Record<string, string> }>(`/machines/${encodeURIComponent(hostId)}/preview`, {
				method: "POST",
				body: { sessionIds: missing.slice(start, start + PREVIEW_BATCH) },
			});
			for (const [id, base] of Object.entries(bases)) previews.set(key(id), { at: Date.now(), base: `${location.origin}${base}` });
		}
		return new Map(wanted.map((id) => [id, previews.get(key(id))!.base]));
	}

	async function previewUrls(hostId: string, requests: Array<{ sessionId: string; sourceUrl: string }>): Promise<string[]> {
		const isArtifact = (sourceUrl: string) => URL.canParse(sourceUrl) && /^ao-preview-artifact\..+\.localhost$/i.test(new URL(sourceUrl).hostname);
		const bases = await previewBases(hostId, requests.filter(({ sourceUrl }) => isArtifact(sourceUrl)).map(({ sessionId }) => sessionId));
		return requests.map(({ sessionId, sourceUrl }) => {
			const raw = sourceUrl.trim();
			if (raw === "") return "";
			const render = RENDER.exec(raw);
			if (render && decodeURIComponent(render[1]!) === sessionId) return `${machineUrl(hostId)}${raw}`;
			if (isArtifact(raw)) {
				const { pathname, search, hash } = new URL(raw);
				return `${bases.get(sessionId)!}${pathname}${search}${hash}`;
			}
			const url = new URL(raw);
			if (url.protocol === "https:" && !url.hostname.endsWith("localhost")) return raw;
			throw new AoError("PREVIEW_NEEDS_DESKTOP_APP", "A page served on the machine itself opens in the desktop app.");
		});
	}

	return {
		list: async () => {
			try {
				return await list();
			} catch (error) {
				reading = undefined;
				if (hosts.length > 0) return hosts;
				return { code: "REMOTE_HOST_LIST_FAILED", message: error instanceof Error ? error.message : String(error), expected: true as const };
			}
		},
		syncAccountHosts: async () => undefined,
		linkAccountHost: async () => undefined,
		rename,
		add: pair,
		update: async (url, changes) => {
			const host = byUrl(url);
			const label = changes.label ?? host.label;
			if (changes.password) return pair({ label, url: changes.url ?? host.url, password: changes.password, expectedHostId: host.hostId });
			if (changes.url !== undefined && changes.url !== host.url) throw new AoError("REMOTE_HOST_PASSWORD_REQUIRED", "Enter the machine's password to change its address.");
			await rename(url, label);
			return "online";
		},
		remove: async () => {
			reading = undefined;
		},
		connect: async (url, hostId) => {
			const host = hosts.find((candidate) => (hostId ? candidate.hostId === hostId : candidate.url === url)) ?? byUrl(url);
			const result = await gatewayRequest<Connection>(`/machines/${encodeURIComponent(host.hostId)}/connect`, { method: "POST" })
				.catch(() => ({ status: "offline" as const }));
			if (result.status !== "online") throw connectionError(host.label, result.status);
			return { ...result.host, base: machineUrl(host.hostId) };
		},
		disconnect: async () => undefined,
		hostUpdate: async (url) => {
			const response = await fetch(updateUrl(url), { cache: "no-store" }).catch(() => null);
			return response?.ok ? parseHostUpdate(await response.json().catch(() => null)) : null;
		},
		checkHostUpdate: async (url) => (await gatewayRequest<{ version: string }>(`${updateUrl(url)}/check`, { method: "POST" })).version,
		startHostUpdate: async (url, version) => parseHostUpdate(await gatewayRequest(updateUrl(url), { method: "POST", ...(version ? { body: { version } } : {}) })),
		previewUrl: async (hostId, sessionId, sourceUrl) => (await previewUrls(hostId, [{ sessionId, sourceUrl }]))[0]!,
		previewUrls,
	};
}

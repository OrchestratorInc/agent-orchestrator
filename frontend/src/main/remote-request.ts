import { BlockList, isIP } from "node:net";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { parseDaemonProbe } from "../shared/daemon-attach";
import { ExpectedIpcError } from "./main-error-capture";
import { DEVICE_TOKEN_PREFIX, type RemoteEntry } from "./remotes-store";

// Remote HTTP lives in the main process for two reasons: the renderer's origin
// is app://renderer and a remote daemon has no reason to allow it through CORS,
// and saved connection passwords must not be sent back to renderer memory.
// The Add Host form necessarily holds a newly typed password until IPC saves it.
// "not-a-daemon" is its own answer because the honest sentence differs: the
// address replied, so telling someone it is unreachable sends them to debug a
// network that is working.
export type RemoteHealth = "online" | "unauthorized" | "offline" | "not-a-daemon" | "incompatible";

export type SavedElsewhere = { savedElsewhere: { label: string; url: string; lent: boolean } };

export class IncompatibleRemoteVersionError extends Error {
	readonly code: string = "INCOMPATIBLE_REMOTE_VERSION_ERROR";
	constructor(readonly hostId?: string) {
		super("Orchestrator versions are incompatible. Update Orchestrator on this computer and the remote host.");
		this.name = "IncompatibleRemoteVersionError";
	}
}

type FetchImpl = typeof fetch;

/** The host answered its identity probe with an HTTP error. */
export class RemoteHttpError extends Error {
	readonly code: string = "REMOTE_HTTP_ERROR";
	constructor(readonly status: number) {
		super(`remote identity probe returned ${status}`);
	}
}

const REFUSED = new Set(["ECONNREFUSED"]);
const DNS = new Set(["ENOTFOUND", "EAI_AGAIN"]);
const TIMED_OUT = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const NO_ROUTE = new Set(["EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN", "ENETDOWN"]);
const DROPPED = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);
const TLS = /^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_|EPROTO$|HOSTNAME_MISMATCH$|INVALID_CA$)/;

// Cloudflare answers these itself when a tunnel or the machine behind it is gone.
const httpFailureCode = (status: number): string => status === 530 || (status >= 521 && status <= 523) ? "tunnel-down" : `http-${status}`;

/** A fixed code for why a check failed, safe to log: never the error's text, which can hold an address. */
export function remoteFailureCode(error: unknown): string {
	if (error instanceof IncompatibleRemoteVersionError) return "incompatible";
	if (error instanceof RemoteHttpError) return httpFailureCode(error.status);
	if (error instanceof SyntaxError) return "bad-answer";
	const { name, code, cause } = (error ?? {}) as { name?: string; code?: unknown; cause?: { code?: unknown } };
	if (name === "TimeoutError" || name === "AbortError") return "timeout";
	const system = String(cause?.code ?? code ?? "");
	if (REFUSED.has(system)) return "refused";
	if (DNS.has(system)) return "dns";
	if (TIMED_OUT.has(system)) return "timeout";
	if (NO_ROUTE.has(system)) return "no-route";
	if (DROPPED.has(system)) return "dropped";
	if (TLS.test(system)) return "tls";
	return error instanceof TypeError ? "network" : "bad-answer";
}

/** Cache only the identity of the daemon attachment confirmed by the supervisor. */
export function createLocalHostIdentity(
	attachment: () => { port: number; pid?: number; generation: number } | null,
	identity = readRemoteIdentity,
): () => Promise<string | null> {
	let cached: { key: string; hostId: string } | undefined;
	const key = (value: NonNullable<ReturnType<typeof attachment>>) => `${value.generation}:${value.port}:${value.pid ?? ""}`;
	return async () => {
		const current = attachment();
		if (!current) { cached = undefined; return null; }
		const currentKey = key(current);
		if (cached?.key === currentKey) return cached.hostId;
		cached = undefined;
		try {
			const hostId = await identity({ url: `http://127.0.0.1:${current.port}` });
			const confirmed = attachment();
			if (!confirmed || key(confirmed) !== currentKey) return null;
			cached = { key: currentKey, hostId };
			return hostId;
		} catch { return null; }
	};
}

/** This is the only remote probe allowed before a saved password is sent. */
export async function readRemoteIdentity(
	entry: Pick<RemoteEntry, "url">,
	fetchImpl: FetchImpl = fetch,
	signal: AbortSignal = AbortSignal.timeout(5_000),
): Promise<string> {
	const url = remoteUrl(entry, "/api/v1/identity");
	const response = await fetchImpl(url.href, { method: "GET", redirect: "error", signal });
	if (!response.ok) throw new RemoteHttpError(response.status);
	const body = (await response.json()) as { hostId?: unknown; apiVersion?: unknown };
	if (typeof body.hostId !== "string" || body.hostId === "") throw new Error("remote identity probe returned no host ID");
	if (body.hostId === "local") throw new Error("remote identity probe returned reserved local host ID");
	if (body.apiVersion !== 1) throw new IncompatibleRemoteVersionError(body.hostId);
	return body.hostId;
}

export async function probeRemote(entry: RemoteEntry, fetchImpl: FetchImpl = fetch, timeoutMs = 5_000): Promise<RemoteHealth> {
	return (await checkRemote(entry, fetchImpl, timeoutMs)).health;
}

/** The host refused an account credential that worked until it was signed out or unlinked. */
export const ACCOUNT_UNLINKED = "ACCOUNT_UNLINKED";

/** `code` is ACCOUNT_UNLINKED, or remoteFailureCode's reason, for the log. */
export type RemoteCheck = { health: RemoteHealth; code?: string };

export async function checkRemote(
	entry: RemoteEntry,
	fetchImpl: FetchImpl = fetch,
	timeoutMs = 5_000,
): Promise<RemoteCheck> {
	try {
		const url = remoteUrl(entry, "/healthz");
		const response = await fetchImpl(url.href, {
			method: "GET",
			redirect: "error",
			headers: {
				Authorization: `Bearer ${entry.password}`,
				...(entry.hostId ? { "X-AO-Expected-Host-ID": entry.hostId } : {}),
			},
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (response.status === 401 || response.status === 403) {
			const answer = await response.json().catch(() => undefined) as { code?: unknown } | undefined;
			return { health: "unauthorized", ...(answer?.code === ACCOUNT_UNLINKED ? { code: ACCOUNT_UNLINKED } : {}) };
		}
		if (!response.ok) return { health: "offline", code: httpFailureCode(response.status) };
		// A status code proves something replied, not that it is a daemon. An SPA
		// catch-all (an Expo dev server on a mistyped port, say) answers every path
		// with 200 and an HTML page; accepting that as the api base hands the whole
		// renderer bodies it will read fields off and crash on.
		const text = await response.text();
		let body: unknown;
		try { body = JSON.parse(text); }
		catch { return { health: "not-a-daemon" }; }
		return parseDaemonProbe("healthz", body) === null ? { health: "not-a-daemon" } : { health: "online" };
	} catch (error) {
		// A transport failure is indistinguishable from a wrong port here, and
		// both mean the same thing to the user: it is not reachable.
		return { health: "offline", code: remoteFailureCode(error) };
	}
}

const ownNetwork = new BlockList();
ownNetwork.addSubnet("127.0.0.0", 8);
ownNetwork.addSubnet("100.64.0.0", 10);
ownNetwork.addAddress("::1", "ipv6");
ownNetwork.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

function onOwnNetwork(url: URL): boolean {
	const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
	const version = isIP(host);
	return version ? ownNetwork.check(host, version === 6 ? "ipv6" : "ipv4") : host === "localhost" || host.endsWith(".ts.net");
}

let ownNetworkOnly = false;

export function restrictRemotesToOwnNetwork(on: boolean): void {
	ownNetworkOnly = on;
}

export function remoteUrl(entry: Pick<RemoteEntry, "url">, path: string): URL {
	const base = (entry.url.includes("://") ? entry.url : `http://${entry.url}`).replace(/\/+$/, "");
	const url = new URL(`${base}${path}`);
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
		throw new Error("remote host must use an HTTP(S) URL without embedded credentials");
	if (ownNetworkOnly && !onOwnNetwork(url)) throw new ExpectedIpcError("Local only is on, so add this host with its Tailscale address.");
	return url;
}

export type PairDeviceResult =
	| { kind: "paired"; token: string; credential: "pairing-code" | "password" }
	| { kind: "unsupported" }
	| { kind: "unauthorized" }
	| { kind: "offline" };

/** Exchanges a pairing code or password for this device's own token. Confirm the
 * host's identity first: this sends the secret. */
export async function pairDevice(
	entry: Pick<RemoteEntry, "url" | "hostId">,
	secret: string,
	device: { name: string; platform: string },
	fetchImpl: FetchImpl = fetch,
	timeoutMs = 8_000,
): Promise<PairDeviceResult> {
	try {
		const response = await fetchImpl(remoteUrl(entry, "/api/v1/remote-host/devices").href, {
			method: "POST",
			redirect: "error",
			headers: {
				Authorization: `Bearer ${secret}`,
				"Content-Type": "application/json",
				...(entry.hostId ? { "X-AO-Expected-Host-ID": entry.hostId } : {}),
			},
			body: JSON.stringify(device),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (response.status === 401) return { kind: "unauthorized" };
		// 404 and 405: a release without device tokens. 403 and 409: this
		// credential cannot pair, or the host's device list is full.
		if ([403, 404, 405, 409, 501].includes(response.status)) return { kind: "unsupported" };
		if (!response.ok) return { kind: "offline" };
		const body = (await response.json()) as { hostId?: unknown; token?: unknown; credential?: unknown };
		if (typeof body.token !== "string" || !body.token.startsWith(DEVICE_TOKEN_PREFIX) || (entry.hostId && body.hostId !== entry.hostId)) return { kind: "offline" };
		return { kind: "paired", token: body.token, credential: body.credential === "pairing-code" ? "pairing-code" : "password" };
	} catch {
		return { kind: "offline" };
	}
}

export async function readAuthErrorCode(entry: RemoteEntry, fetchImpl: FetchImpl = fetch, timeoutMs = 5_000): Promise<string | undefined> {
	try {
		const response = await fetchImpl(remoteUrl(entry, "/healthz").href, {
			method: "GET",
			redirect: "error",
			headers: { Authorization: `Bearer ${entry.password}`, ...(entry.hostId ? { "X-AO-Expected-Host-ID": entry.hostId } : {}) },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (response.status !== 401) return undefined;
		const body = (await response.json()) as { code?: unknown };
		return typeof body.code === "string" ? body.code : undefined;
	} catch {
		return undefined;
	}
}

export type HostUpdateView = { version: string; supported: boolean; method?: "service" | "app"; state: "idle" | "updating" | "failed"; error?: string };

function parseHostUpdate(body: unknown): HostUpdateView | null {
	const value = body as Partial<HostUpdateView> | null;
	if (typeof value?.version !== "string" || typeof value.supported !== "boolean" || !["idle", "updating", "failed"].includes(value.state ?? "")) return null;
	return {
		version: value.version,
		supported: value.supported,
		...(value.method === "service" || value.method === "app" ? { method: value.method } : {}),
		state: value.state!,
		...(typeof value.error === "string" && value.error ? { error: value.error } : {}),
	};
}

export async function readHostUpdate(entry: RemoteEntry, fetchImpl: FetchImpl = fetch, timeoutMs = 5_000): Promise<HostUpdateView | null> {
	try {
		const response = await fetchImpl(remoteUrl(entry, "/api/v1/remote-host/update").href, {
			method: "GET",
			redirect: "error",
			headers: { Authorization: `Bearer ${entry.password}`, ...(entry.hostId ? { "X-AO-Expected-Host-ID": entry.hostId } : {}) },
			signal: AbortSignal.timeout(timeoutMs),
		});
		return response.ok ? parseHostUpdate(await response.json()) : null;
	} catch {
		return null;
	}
}

export async function checkHostUpdate(entry: RemoteEntry, fetchImpl: FetchImpl = fetch, timeoutMs = 50_000): Promise<string> {
	const response = await fetchImpl(remoteUrl(entry, "/api/v1/remote-host/update/check").href, {
		method: "POST",
		redirect: "error",
		headers: { Authorization: `Bearer ${entry.password}`, ...(entry.hostId ? { "X-AO-Expected-Host-ID": entry.hostId } : {}) },
		signal: AbortSignal.timeout(timeoutMs),
	}).catch(() => null);
	const body = (await response?.json().catch(() => null)) as { message?: unknown; version?: unknown } | null | undefined;
	if (response?.ok && typeof body?.version === "string" && body.version) return body.version;
	throw new AoError("HOST_UPDATE_CHECK_FAILED", typeof body?.message === "string" && body.message ? body.message : "That computer didn't say which version it installs. Try again.");
}

export async function startHostUpdate(entry: RemoteEntry, version?: string, fetchImpl: FetchImpl = fetch, timeoutMs = 15_000): Promise<HostUpdateView | null> {
	const response = await fetchImpl(remoteUrl(entry, "/api/v1/remote-host/update").href, {
		method: "POST",
		redirect: "error",
		headers: { Authorization: `Bearer ${entry.password}`, ...(entry.hostId ? { "X-AO-Expected-Host-ID": entry.hostId } : {}), ...(version ? { "Content-Type": "application/json" } : {}) },
		...(version ? { body: JSON.stringify({ version }) } : {}),
		signal: AbortSignal.timeout(timeoutMs),
	}).catch(() => null);
	if (!response || response.status >= 502) return null;
	const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
	if (!response.ok) throw new AoError("HOST_UPDATE_START_FAILED", typeof body?.message === "string" && body.message ? body.message : `the host refused the update (${response.status})`);
	return parseHostUpdate(body);
}

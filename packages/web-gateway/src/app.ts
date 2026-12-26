import type { GatewayConfig } from "./config";
import { escapesPrefix, failure, fromThisApp, isRecord, isWebSocketUpgrade, json, loadsCode, redirect, relayedRequestHeaders, relayedResponse } from "./http";
import { machineHeaders, type MachineHealth } from "./machines";
import { clearSessionCookie, clearSignInCookie, readSessionId, readSignIn, safeReturnPath, sessionCookie, signInCookie } from "./session-cookie";
import type { MachineFailure, SessionVault } from "./vault";
import { authenticate, authorizeUrl, logoutUrl, randomToken, sha256 } from "./workos";

type VaultMethods = "open" | "account" | "close" | "credential" | "listMachines" | "connectMachine" | "machineTarget" | "distrustMachine" | "pairMachine" | "renameMachine" | "createPreviews" | "preview";
export type Vault = Pick<SessionVault, VaultMethods>;

export type GatewayDeps = {
	config: GatewayConfig;
	vault: (name: string) => Vault;
	assets: (request: Request) => Promise<Response>;
	fetch: typeof fetch;
};

const CLOUD_PREFIX = "/api/cloud/v1";
const PUBLIC_READS = new Set([`${CLOUD_PREFIX}/public/free-cloud`, `${CLOUD_PREFIX}/public/plans`]);
const WORKER_ROUTES = new RegExp(`^${CLOUD_PREFIX}/worker(?:/|$)`);
const MACHINE_DIRECTORY = `${CLOUD_PREFIX}/me/hosts`;
const MACHINE_LISTING = new RegExp(`^${MACHINE_DIRECTORY}/[^/]+$`);
const ARTIFACT_SHARES = new RegExp(`^${CLOUD_PREFIX}/me/artifact-shares(?:/|$)|/sessions/[^/]+/artifacts/share$`);
const MACHINE_ROUTES = /^\/(?:api\/v1\/.+|healthz|mux)$/;
const MAX_CONTROL_BODY = 64 * 1024;
const MAX_PREVIEWS = 200;
const APP_PAGES = /^\/(?:$|index\.html$|s\/[A-Za-z0-9]{1,64}\/?$|app\/share\/?$|open\/(?:session|project)\/.+$)/;
const APP_PAGE_HEADERS = {
	"cache-control": "no-cache",
	"content-security-policy": "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
	"cross-origin-opener-policy": "same-origin",
	"permissions-policy": "camera=(), geolocation=(), payment=(), usb=()",
	"referrer-policy": "no-referrer",
	"strict-transport-security": "max-age=31536000",
	"x-content-type-options": "nosniff",
};

const MACHINE_FAILURES: Record<MachineFailure, [number, string, string]> = {
	"signed-out": [401, "no_token", "Sign in to Orchestrator Cloud to reach this machine."],
	unavailable: [502, "UPSTREAM_UNAVAILABLE", "Orchestrator Cloud is unavailable. Try again."],
	unknown: [404, "HOST_UNKNOWN", "This machine is not on your account."],
	private: [502, "HOST_PRIVATE", "This machine's address only works on its own network."],
	offline: [502, "UPSTREAM_UNAVAILABLE", "remote daemon unreachable"],
	"not-a-daemon": [502, "UPSTREAM_UNAVAILABLE", "Something other than Orchestrator answered at this machine's address."],
	unauthorized: [502, "HOST_UNAUTHORIZED", "The machine no longer accepts this account's credential."],
	"identity-changed": [502, "HOST_IDENTITY_UNVERIFIED", "remote host identity not verified"],
	incompatible: [426, "HOST_API_INCOMPATIBLE", "Orchestrator versions are incompatible. Update Orchestrator on the remote machine."],
} satisfies Record<Exclude<MachineHealth, "online"> | MachineFailure, [number, string, string]>;

export function createGateway(deps: GatewayDeps): (request: Request) => Promise<Response> {
	const { config } = deps;

	const vaultFor = async (request: Request): Promise<{ id: string; name: string; vault: Vault } | null> => {
		const id = readSessionId(request);
		if (!id) return null;
		const name = await sha256(id);
		return { id, name, vault: deps.vault(name) };
	};

	const signedOut = (request: Request) =>
		failure(401, "no_token", "No Orchestrator Cloud session is available. Sign in and try again.", readSessionId(request) ? [clearSessionCookie(request)] : []);

	const machineFailure = (request: Request, status: MachineFailure): Response =>
		status === "signed-out" ? signedOut(request) : failure(...MACHINE_FAILURES[status]);

	const callbackUrl = (request: Request) => new URL("/auth/callback", request.url).toString();

	async function signIn(request: Request): Promise<Response> {
		const params = new URL(request.url).searchParams;
		const pending = { state: randomToken(16), verifier: randomToken(32), returnTo: safeReturnPath(params.get("return_to")) };
		const location = authorizeUrl(config, {
			redirectUri: callbackUrl(request),
			challenge: await sha256(pending.verifier),
			state: pending.state,
			prompt: params.get("prompt") === "login" ? "login" : undefined,
		});
		return redirect(location, [signInCookie(request, pending)]);
	}

	async function finishSignIn(request: Request): Promise<Response> {
		const params = new URL(request.url).searchParams;
		const pending = readSignIn(request, params.get("state"));
		const code = params.get("code");
		if (!pending || !code) return redirect("/?sign_in=failed", pending ? [clearSignInCookie(request, pending.state)] : []);
		const cleared = clearSignInCookie(request, pending.state);
		const result = await authenticate(config, { grant_type: "authorization_code", code, code_verifier: pending.verifier }, deps.fetch);
		if (result.status !== "ok") return redirect("/?sign_in=failed", [cleared]);
		await (await vaultFor(request))?.vault.close();
		const id = randomToken(32);
		await deps.vault(await sha256(id)).open(result.grant);
		return redirect(pending.returnTo, [cleared, sessionCookie(request, id)]);
	}

	async function signOut(request: Request): Promise<Response> {
		const workosSession = await (await vaultFor(request))?.vault.close();
		return json(200, { logoutUrl: workosSession ? logoutUrl(config, workosSession, new URL("/", request.url).toString()) : null }, [clearSessionCookie(request)]);
	}

	async function currentSession(request: Request): Promise<Response> {
		const session = await vaultFor(request);
		const account = await session?.vault.account() ?? null;
		const cookies = session ? [account ? sessionCookie(request, session.id) : clearSessionCookie(request)] : [];
		return json(200, { account, controlPlaneUrl: config.controlPlaneUrl, environment: config.environment }, cookies);
	}

	async function auth(request: Request, pathname: string): Promise<Response> {
		if (pathname === "/auth/login" && request.method === "GET") return signIn(request);
		if (pathname === "/auth/callback" && request.method === "GET") return finishSignIn(request);
		if (!fromThisApp(request)) return failure(403, "forbidden", "Cross-origin request refused.");
		if (pathname === "/auth/session" && request.method === "GET") return currentSession(request);
		if (pathname === "/auth/logout" && request.method === "POST") return signOut(request);
		return failure(404, "not_found", "Not found.");
	}

	async function cloud(request: Request, url: URL): Promise<Response> {
		const { pathname } = url;
		const upgrade = isWebSocketUpgrade(request);
		const read = request.method === "GET" || request.method === "HEAD";
		if (escapesPrefix(pathname)) return failure(404, "not_found", "Not found.");
		const route = decodeURIComponent(pathname).replace(/\/+/g, "/").replace(/\/$/, "");
		if (WORKER_ROUTES.test(route)) return failure(404, "not_found", "Not found.");
		if (!read && ARTIFACT_SHARES.test(route)) {
			return failure(403, "desktop_required", "Artifact links are published and changed in the Orchestrator desktop app.");
		}
		if (request.method === "PUT" && MACHINE_LISTING.test(route)) {
			return failure(403, "forbidden", "Machines are added and renamed through /machines.");
		}
		const headers = relayedRequestHeaders(request);
		const session = await vaultFor(request);
		const expectedAccount = request.headers.get("x-ao-account");
		if (!PUBLIC_READS.has(route) || !read) {
			const credential = await session?.vault.credential() ?? { status: "signed-out" as const };
			if (credential.status === "signed-out") return signedOut(request);
			if (credential.status === "unavailable") return failure(502, "upstream_unavailable", "Orchestrator Cloud sign-in is unavailable. Try again.");
			if (expectedAccount !== null && expectedAccount !== credential.userId) {
				return failure(409, "account_changed", "You signed in to another Orchestrator Cloud account since this started, so it was not sent.");
			}
			headers.set("authorization", `Bearer ${credential.token}`);
		}
		const upstream = await relay(request, `${config.controlPlaneUrl}${pathname}${url.search}`, headers);
		if (!upstream) return failure(502, "upstream_unavailable", "Orchestrator Cloud is unavailable. Try again.");
		if (upgrade) return upstream.status === 101 ? upstream : relayedResponse(upstream);
		if (upstream.status === 401 && session) return refusedByCloud(request, upstream, session.vault);
		if (read && upstream.ok && route === MACHINE_DIRECTORY) return machineDirectory(upstream);
		return relayedResponse(upstream);
	}

	async function refusedByCloud(request: Request, upstream: Response, vault: Vault): Promise<Response> {
		const body: unknown = await upstream.json().catch(() => null);
		const deleted = isRecord(body) && body.code === "account_deleted";
		if (deleted) await vault.close();
		return json(401, isRecord(body) ? body : { error: "unauthorized", code: "unauthorized", message: "Orchestrator Cloud refused this session." }, deleted ? [clearSessionCookie(request)] : []);
	}

	async function machineDirectory(upstream: Response): Promise<Response> {
		const body: unknown = await upstream.json().catch(() => null);
		if (!isRecord(body)) return failure(502, "upstream_unavailable", "Orchestrator Cloud is unavailable. Try again.");
		const hosts = Array.isArray(body.hosts) ? body.hosts.filter(isRecord).map(({ token: _token, ...host }) => host) : [];
		const { token: _token, ...rest } = body;
		return json(200, { ...rest, hosts });
	}

	async function relay(request: Request, target: string, headers: Headers): Promise<Response | null> {
		const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
		try {
			return await deps.fetch(target, {
				method: request.method,
				headers,
				redirect: "manual",
				signal: request.signal,
				...(hasBody ? { body: request.body, duplex: "half" } : {}),
			} as RequestInit);
		} catch {
			return null;
		}
	}

	async function machine(request: Request, url: URL): Promise<Response> {
		const [, hostId = "", route = ""] = /^\/host\/([^/]+)(\/.*)$/.exec(url.pathname) ?? [];
		if (!MACHINE_ROUTES.test(route) || escapesPrefix(route)) return failure(404, "not_found", "Not found.");
		const session = await vaultFor(request);
		if (!session) return signedOut(request);
		return relayToMachine(request, session.vault, hostId, `${route}${url.search}`);
	}

	async function relayToMachine(request: Request, vault: Vault, hostId: string, route: string, respond: (upstream: Response) => Response = relayedResponse): Promise<Response> {
		const target = await vault.machineTarget(hostId);
		if (target.status !== "online") return machineFailure(request, target.status);
		const headers = relayedRequestHeaders(request);
		for (const [name, value] of Object.entries(machineHeaders(target))) headers.set(name, value);
		const upstream = await relay(request, `${target.origin}${route}`, headers);
		if (!upstream) return machineFailure(request, "offline");
		if (upstream.status === 401 || upstream.status === 421) await vault.distrustMachine(hostId);
		return respond(upstream);
	}

	async function preview(request: Request, url: URL): Promise<Response> {
		const [, vaultName = "", id = "", path = ""] = /^\/preview\/([\w-]{43})\.([\w-]{32})\/(.+)$/.exec(url.pathname) ?? [];
		const fromAppPage = request.headers.get("sec-fetch-site") === "same-origin" && loadsCode(request);
		if (!path || escapesPrefix(path) || fromAppPage || (request.method !== "GET" && request.method !== "HEAD")) return failure(404, "not_found", "Not found.");
		const vault = deps.vault(vaultName);
		const target = await vault.preview(id);
		if (!target) return failure(404, "preview_expired", "This preview has expired. Open it again from the session.");
		const query = new URLSearchParams(url.search);
		query.set("source", "artifact");
		query.set("raw", "true");
		return relayToMachine(request, vault, target.hostId, `/api/v1/sessions/${encodeURIComponent(target.sessionId)}/preview/files/${path}?${query}`, (upstream) =>
			relayedResponse(upstream, "sandbox allow-scripts allow-forms allow-popups allow-modals", { "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" }));
	}

	async function controlBody(request: Request): Promise<Record<string, unknown> | null> {
		const text = await request.text();
		if (text.length > MAX_CONTROL_BODY) return null;
		try {
			const body: unknown = JSON.parse(text);
			return isRecord(body) ? body : null;
		} catch {
			return null;
		}
	}

	async function machines(request: Request, pathname: string): Promise<Response> {
		const session = await vaultFor(request);
		if (!session) return signedOut(request);
		const { vault } = session;
		if (pathname === "/machines" && request.method === "GET") {
			const list = await vault.listMachines();
			return list.status === "ok" ? json(200, { hosts: list.hosts }) : machineFailure(request, list.status);
		}
		if (pathname === "/machines" && request.method === "POST") {
			const body = await controlBody(request);
			const { label, url, password, expectedHostId } = body ?? {};
			if (typeof label !== "string" || !label.trim() || typeof url !== "string" || typeof password !== "string" || !/^[\x21-\x7e]{1,512}$/.test(password)) {
				return failure(400, "invalid_request", "A machine needs a name, an address and its password.");
			}
			return json(200, await vault.pairMachine({ label, url, password, ...(typeof expectedHostId === "string" ? { expectedHostId } : {}) }));
		}
		const [, hostId = "", action = ""] = /^\/machines\/([^/]+)(?:\/(connect|preview))?$/.exec(pathname) ?? [];
		if (hostId && action === "connect" && request.method === "POST") return json(200, await vault.connectMachine(hostId));
		if (hostId && action === "preview" && request.method === "POST") {
			const sessionIds = (await controlBody(request))?.sessionIds;
			if (!Array.isArray(sessionIds) || sessionIds.length > MAX_PREVIEWS || !sessionIds.every((id) => typeof id === "string")) return failure(400, "invalid_request", "Name the sessions to preview.");
			const ids = await vault.createPreviews(hostId, sessionIds);
			return ids ? json(200, { bases: Object.fromEntries(Object.entries(ids).map(([sessionId, id]) => [sessionId, `/preview/${session.name}.${id}`])) }) : failure(404, "not_found", "Not found.");
		}
		if (hostId && !action && request.method === "PATCH") {
			const label = (await controlBody(request))?.label;
			if (typeof label !== "string" || !label.trim()) return failure(400, "invalid_request", "A machine needs a name.");
			return await vault.renameMachine(hostId, label) ? json(200, { ok: true }) : failure(502, "upstream_unavailable", "Orchestrator Cloud did not save the name. Try again.");
		}
		return failure(404, "not_found", "Not found.");
	}

	async function page(request: Request, url: URL): Promise<Response> {
		if (request.method !== "GET" && request.method !== "HEAD") return failure(405, "method_not_allowed", "Method not allowed.");
		if (!APP_PAGES.test(url.pathname)) return deps.assets(request);
		const upstream = await deps.assets(new Request(new URL("/index.html", url), { method: request.method, headers: request.headers }));
		const headers = new Headers(upstream.headers);
		for (const [name, value] of Object.entries(APP_PAGE_HEADERS)) {
			if (name !== "strict-transport-security" || url.protocol === "https:") headers.set(name, value);
		}
		return new Response(upstream.body, { status: upstream.status, headers });
	}

	return async (request) => {
		const url = new URL(request.url);
		const { pathname } = url;
		if (pathname.startsWith("/auth/")) return auth(request, pathname);
		if (pathname.startsWith("/preview/")) return preview(request, url);
		const relayed = pathname === CLOUD_PREFIX || pathname.startsWith(`${CLOUD_PREFIX}/`) || pathname.startsWith("/host/");
		const controls = pathname === "/machines" || pathname.startsWith("/machines/");
		if (!relayed && !controls) return pathname.startsWith("/api/") ? failure(404, "not_found", "Not found.") : page(request, url);
		if (!fromThisApp(request) || loadsCode(request)) return failure(403, "forbidden", "Cross-origin request refused.");
		if (controls) return machines(request, pathname);
		return pathname.startsWith("/host/") ? machine(request, url) : cloud(request, url);
	};
}

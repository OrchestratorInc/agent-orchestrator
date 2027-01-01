import { createHmac, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { createSecureServer } from "node:http2";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import type { TLSSocket } from "node:tls";
import { WebSocket, WebSocketServer } from "ws";
import { agentBrowserRunning, agentViewerUrl, DEVTOOLS_PAGE_TAIL, HOP_BY_HOP_HEADERS, listenOnStablePort } from "./agent-viewer";
import { getCloudAccessToken } from "./cloud-auth";
import { sameControlPlaneUrl, type ControlPlaneUrlResolver } from "./cloud-control-plane-url";
import { parseCloudBaseUrl } from "./cloud-cp-proxy";
import { previewCertificate } from "./preview-certificate";

// Loopback HTTPS proxy fronting AO Cloud sessions' agent browsers (the
// Chromium a sandbox's agent drives, streamed by its CDP viewer), which the
// Browser panel shows as agent tabs. A tab cannot put the person's cloud
// bearer on its requests, and the viewer reaches its socket, uploads and
// downloads by paths on its own origin. So each session's viewer gets its own
// preview origin here, and every request it makes goes to the control
// plane's agent-browser route with a fresh bearer and without its cookies.
//
// The agent browser can drive the person's logged-in pages: a socket or an
// upload is taken only from the viewer's own origin.
export type CloudAgentProxy = {
	/** The session's agent browser for its agent tab; "" when the sandbox has none. With startBrowser, also one the agent has not used yet, and "forbidden" when the person may only view the session. Without it, "reconnecting" while the session's worker is coming back: ask again within seconds. */
	agentBrowserUrl: (baseUrl: unknown, orgId: unknown, sessionId: unknown, startBrowser?: unknown) => Promise<string>;
	/** Whether a URL is one of the agent-browser viewers this proxy serves now. */
	isAgentBrowserUrl: (url: string) => boolean;
	onPageConnected: (listener: (id: string) => void) => () => void;
	/** Calls listener with a DevTools window's id when its page connection is lost, or failed before it was up (connected: false), and with no id when the proxy closes under all of them. Not when the window left first. */
	onPageDisconnected: (listener: PageDisconnected) => () => void;
	close: () => Promise<void>;
};

export type PageDisconnected = (window: string | undefined, connected: boolean) => void;

type Target = { base: URL; orgId: string; sessionId: string };
type Running = { port: number; hosts: Map<string, Target>; stop: () => Promise<void> };

// What both HTTP/1.1 and HTTP/2 requests to the TLS server look like here.
type ProxyRequest = Readable & { headers: IncomingHttpHeaders; url?: string; method?: string; authority?: string };
type ProxyResponse = Writable & { headersSent: boolean; writeHead(status: number, headers?: OutgoingHttpHeaders): unknown };

// Next to cloud-auth.bin: origins stay the same across restarts, so the
// viewer keeps its storage, and cannot be guessed without this file.
const SECRET_FILE = "cloud-agent-browser.key";
const ID = /^[\w-]{1,128}$/;
// The viewer's own routes, by method; its socket is ws/cdp. DevTools for one
// tab: the front end's files and that page's socket (never the browser's).
const GET_TAILS = /^(?:v\/cdp|stats|download\/[\w-]+|devtools\/(?:\w[\w-]*(?:\.\w[\w-]*)*\/)*\w[\w-]*(?:\.\w[\w-]*)*\.(?:html|js|mjs|css|json|map|svg|png|avif|webp|gif|wasm|ttf|woff2?))$/;
// DevTools sends large messages (heap snapshots, traces). The control plane
// takes up to 64 MiB from the window; past 512 MiB no JavaScript string holds one.
const DEVTOOLS_MAX_CLIENT_MESSAGE = 64 * 1024 * 1024;
const DEVTOOLS_MAX_PAGE_MESSAGE = 512 * 1024 * 1024;
// Past this much waiting for a slow reader, a socket's other side is paused.
const MAX_SOCKET_BACKLOG = 1024 * 1024;
const STRIP_REQUEST_HEADERS = new Set(["host", "origin", "cookie", "authorization", "proxy-authorization", ...HOP_BY_HOP_HEADERS]);
// The CP's cookies are not the viewer's.
const STRIP_RESPONSE_HEADERS = new Set([...HOP_BY_HOP_HEADERS, "set-cookie"]);

// Never the URL: the viewer puts its token in the query.
function warn(message: string): void {
	console.warn(`[cloud-agent-proxy] ${message}`);
}

async function loadSecret(dataDir: string): Promise<Buffer> {
	const file = path.join(dataDir, SECRET_FILE);
	const existing = await readFile(file).catch(() => null);
	if (existing?.length === 32) return existing;
	const secret = randomBytes(32);
	await mkdir(dataDir, { recursive: true });
	await writeFile(file, secret, { mode: 0o600 });
	await chmod(file, 0o600);
	return secret;
}

// How long the relay waits for a stuck write before both ends close. A write
// reports nothing until all of it is out, so large ones get time for 1 Mbit/s.
export function stalledWriteMs(waitingBytes: number): number {
	return 120_000 + Math.min(waitingBytes, DEVTOOLS_MAX_CLIENT_MESSAGE) / 125;
}

function relay(from: WebSocket, to: WebSocket, stalledMs: typeof stalledWriteMs, onStalled: () => void): () => void {
	let stalled: ReturnType<typeof setTimeout> | undefined;
	const clearStall = () => {
		clearTimeout(stalled);
		stalled = undefined;
	};
	// Pausing limits memory. Independently, even the last few queued bytes
	// can stall. Only a completed write or a shrinking queue buys more time.
	const watchWrite = () => {
		const waiting = to.bufferedAmount;
		if (waiting === 0 || stalled || to.readyState !== WebSocket.OPEN) return;
		stalled = setTimeout(() => {
			stalled = undefined;
			if (to.bufferedAmount < waiting) return watchWrite();
			onStalled();
			from.terminate();
			to.terminate();
		}, stalledMs(waiting));
		stalled.unref();
	};
	from.once("close", clearStall);
	to.once("close", clearStall);
	from.on("message", (data, isBinary) => {
		if (to.readyState !== WebSocket.OPEN) return;
		to.send(data, { binary: isBinary }, () => {
			clearStall();
			watchWrite();
			if (to.bufferedAmount <= MAX_SOCKET_BACKLOG && from.isPaused) from.resume();
		});
		if (to.bufferedAmount > MAX_SOCKET_BACKLOG) from.pause();
		watchWrite();
	});
	// A paused socket would not finish its own close.
	to.once("close", () => from.resume());
	return watchWrite;
}

function cpUrl({ base, orgId, sessionId }: Target, tail: string, search = ""): URL {
	const basePath = base.pathname.replace(/\/+$/, "");
	return new URL(`${base.origin}${basePath}/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(sessionId)}/agent-browser/${tail}${search}`);
}

// How long to leave a session whose agent browser is not connected before
// asking the CP again: its Retry-After in seconds, kept within reason.
export function retryAfterMs(header: string | null): number {
	const seconds = Number(header);
	if (!header || !Number.isFinite(seconds)) return 30_000;
	return Math.min(Math.max(seconds, 5), 300) * 1_000;
}

// Whether a 409 says the worker is reconnecting rather than that the sandbox
// has no agent browser (older CPs never say so).
async function workerReconnecting(response: Response): Promise<boolean> {
	const body: unknown = await response.json().catch(() => undefined);
	return (body as { details?: { reason?: unknown } } | null | undefined)?.details?.reason === "worker_reconnecting";
}

/**
 * controlPlaneUrl, when given, is the configured control plane: the bearer
 * goes only there, and a session named on any other gets no agent browser.
 */
export function createCloudAgentProxy(getDataDir: () => string, controlPlaneUrl?: ControlPlaneUrlResolver, stalledMs = stalledWriteMs, heartbeatMs = 4_000): CloudAgentProxy {
	const connected = new Set<(id: string) => void>();
	const disconnected = new Set<PageDisconnected>();
	// Each DevTools window's current connection: a reload can outrun the end of its last one.
	const pageConnections = new Map<string, () => void>();
	const bearer = async (): Promise<string | null> => (await getCloudAccessToken(getDataDir()).catch(() => null)) || null;
	let secret: Promise<Buffer> | undefined;
	const loadKey = (): Promise<Buffer> =>
		(secret ??= loadSecret(getDataDir()).catch((error: unknown) => {
			secret = undefined;
			throw error;
		}));
	let current: Promise<Running> | undefined;
	let live: Running | undefined;
	// Sessions whose agent browser the CP said is not connected, until when
	// not to ask it again (its Retry-After).
	const notConnectedUntil = new Map<string, { until: number }>();

	const start = async (key: Buffer): Promise<Running> => {
		const hosts = new Map<string, Target>();
		const sockets = new Set<TLSSocket>();
		const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
		const devtoolsWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: DEVTOOLS_MAX_CLIENT_MESSAGE });
		let port = 0;

		// The registered session a request is for, the viewer's own origin, and
		// the route it asks for; null for any other host.
		const route = (rawHost: string | undefined, rawUrl: string | undefined) => {
			const hostname = rawHost?.toLowerCase().replace(/:\d+$/, "") ?? "";
			const target = hosts.get(hostname);
			if (!target || !rawUrl?.startsWith("/")) return null;
			const url = new URL(`http://localhost${rawUrl}`);
			return { target, origin: `https://${hostname}:${port}`, tail: url.pathname.slice(1), search: url.search };
		};

		const answer = (res: ProxyResponse, status: number, error: string): void => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify({ error }));
		};

		const handleRequest = async (req: ProxyRequest, res: ProxyResponse): Promise<void> => {
			// HTTP/2 carries the host in :authority rather than a Host header.
			const found = route(req.headers.host ?? req.authority, req.url);
			const allowed = found && ((req.method === "GET" && GET_TAILS.test(found.tail)) || (req.method === "POST" && found.tail === "upload"));
			if (!found || !allowed) return answer(res, 404, "unknown path");
			const origin = req.headers.origin;
			if (req.method === "GET" ? origin !== undefined && origin !== found.origin : origin !== found.origin) {
				return answer(res, 403, "agent browser origin mismatch");
			}
			// Closing the tab must also close its request to the CP.
			let proxied: ClientRequest | undefined;
			let left = false;
			res.once("close", () => {
				left = !res.writableEnded;
				if (left) proxied?.destroy();
			});
			const token = await bearer();
			if (left) return;
			if (!token) return answer(res, 401, "no Orchestrator Cloud session");
			const headers: OutgoingHttpHeaders = {};
			for (const [name, value] of Object.entries(req.headers)) {
				// HTTP/2 pseudo-headers (":authority", ":path") are not forwardable headers.
				if (!name.startsWith(":") && !STRIP_REQUEST_HEADERS.has(name)) headers[name] = value;
			}
			headers.authorization = `Bearer ${token}`;
			const fail = (error: Error): void => {
				// The tab left (destroying the request reports an error): no one to answer.
				if (left) return;
				warn(`control plane failed on ${req.method} ${found.tail.split("/", 1)[0]} (${error.message})`);
				if (res.headersSent) res.destroy(error);
				else answer(res, 502, "Orchestrator Cloud unreachable");
			};
			const url = cpUrl(found.target, found.tail, found.search);
			proxied = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, { method: req.method, headers }, (upstream) => {
				const status = upstream.statusCode ?? 0;
				// HTTP/2 carries only 200-599 as a final status: writeHead would throw on the rest.
				if (!(status >= 200 && status <= 599)) {
					upstream.resume();
					return fail(new Error(`invalid status ${status}`));
				}
				const out: OutgoingHttpHeaders = {};
				for (const [name, value] of Object.entries(upstream.headers)) {
					if (!STRIP_RESPONSE_HEADERS.has(name)) out[name] = value;
				}
				res.writeHead(status, out);
				// Destroyed with an error, a cut-off download is not taken as complete.
				const cut = () => res.destroy(new Error("control plane response ended early"));
				upstream.on("aborted", cut);
				upstream.on("error", cut);
				upstream.pipe(res);
			});
			proxied.setTimeout(0);
			proxied.on("error", fail);
			// Streamed both ways: uploads and downloads can be large.
			req.pipe(proxied);
		};

		const handleUpgrade = async (req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> => {
			const found = route(req.headers.host, req.url);
			if (!found) return void socket.destroy();
			const origin = req.headers.origin;
			const devtools = DEVTOOLS_PAGE_TAIL.test(found.tail);
			if (origin !== found.origin || !(devtools || found.tail === "ws/cdp")) return void socket.destroy();
			let client: WebSocket | undefined;
			const window = devtools ? new URLSearchParams(found.search).get("window") : null;
			const pageLost = () => {
				if (!window || pageConnections.get(window) !== pageLost) return;
				pageConnections.delete(window);
				for (const listener of disconnected) listener(window, client !== undefined);
			};
			if (window) pageConnections.set(window, pageLost);
			// The window left by itself: nothing to tell it.
			socket.once("close", () => {
				if (window && pageConnections.get(window) === pageLost) pageConnections.delete(window);
			});
			const token = await bearer();
			if (socket.destroyed) return;
			if (!token) {
				pageLost();
				return void socket.destroy();
			}
			const url = cpUrl(found.target, found.tail, devtools ? "" : found.search);
			url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
			const upstream = new WebSocket(url, {
				headers: { authorization: `Bearer ${token}` }, perMessageDeflate: false, handshakeTimeout: 8_000,
				...(devtools ? { maxPayload: DEVTOOLS_MAX_PAGE_MESSAGE } : {}),
			});
			// Unheard, a socket error would crash the main process; "close" follows it.
			upstream.on("error", (error: Error) => warn(`control plane socket failed (${error.message})`));
			let transport: Socket | undefined;
			if (devtools) upstream.once("upgrade", (response) => { transport = response.socket; });
			const abandon = () => upstream.terminate();
			socket.once("close", abandon);
			upstream.once("close", () => {
				if (!client || client.readyState === WebSocket.OPEN) pageLost();
				if (client) client.close(); else socket.destroy();
			});
			upstream.once("open", () => {
				socket.off("close", abandon);
				if (socket.destroyed) return void upstream.terminate();
				(devtools ? devtoolsWss : wss).handleUpgrade(req, socket, head, (accepted) => {
					client = accepted;
					if (window && pageConnections.get(window) === pageLost) {
						for (const listener of connected) listener(window);
					}
					const watchWrite = relay(accepted, upstream, stalledMs, pageLost);
					// A paused service leaves an idle inspector socket open. Check it
					// from main even when the inspector renderer is minimized.
					if (devtools) {
						let waiting = false;
						let received = 0;
						upstream.on("pong", () => { waiting = false; });
						const timer = setInterval(() => {
							if (upstream.bufferedAmount) watchWrite();
							if (upstream.readyState !== WebSocket.OPEN || upstream.isPaused || upstream.bufferedAmount) {
								waiting = false;
								return;
							}
							// A pong can be queued behind a large frame. ws emits
							// message only at its end, so count incoming bytes.
							const bytes = transport?.bytesRead ?? 0;
							if (waiting && bytes === received) return upstream.terminate();
							received = bytes;
							waiting = true;
							upstream.ping();
						}, heartbeatMs);
						upstream.once("close", () => clearInterval(timer));
					}
					// A message it cannot take, such as one past maxPayload.
					accepted.on("error", pageLost);
					relay(upstream, accepted, stalledMs, pageLost);
					accepted.once("close", () => upstream.close());
				});
			});
		};

		const { cert, key: tlsKey } = previewCertificate();
		// HTTPS so the Browser panel trusts it as a preview (preview-certificate.ts);
		// HTTP/1.1 stays on for the socket.
		const server = createSecureServer({ cert, key: tlsKey, allowHTTP1: true });
		server.on("secureConnection", (socket: TLSSocket) => {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
		});
		// A sign-out mid-request (the bearer lookup reports it) stops this server
		// under the request: that must not reach the main process as a rejection.
		server.on("request", (req, res) => void handleRequest(req, res).catch(() => res.destroy()));
		server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => void handleUpgrade(req, socket, head).catch(() => socket.destroy()));
		port = await listenOnStablePort(server, createHmac("sha256", key).update("port").digest());
		return {
			port,
			hosts,
			stop: () => new Promise<void>((resolve) => {
				hosts.clear();
				// close() alone waits on open sockets forever.
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
		};
	};

	const running = (key: Buffer): Promise<Running> => {
		if (!current) {
			const opening: Promise<Running> = start(key).then(async (started) => {
				// Closed while it was starting.
				if (current !== opening) {
					await started.stop();
					throw new Error("the cloud agent browser proxy closed");
				}
				live = started;
				return started;
			});
			current = opening;
			// A start that failed is not kept: the next session tries again.
			opening.catch(() => {
				if (current === opening) current = undefined;
			});
		}
		return current;
	};

	return {
		onPageConnected: (listener) => {
			connected.add(listener);
			return () => { connected.delete(listener); };
		},
		onPageDisconnected: (listener) => {
			disconnected.add(listener);
			return () => { disconnected.delete(listener); };
		},
		agentBrowserUrl: async (baseUrl, orgId, sessionId, startBrowser) => {
			const base = parseCloudBaseUrl(baseUrl);
			if (typeof orgId !== "string" || typeof sessionId !== "string" || !ID.test(orgId) || !ID.test(sessionId)) {
				throw new Error("invalid cloud agent browser session");
			}
			if (controlPlaneUrl) {
				const configured = await controlPlaneUrl();
				if (!configured || !sameControlPlaneUrl(base.href, configured)) return "";
			}
			const target: Target = { base, orgId, sessionId };
			// Only a sandbox whose agent browser runs has an agent tab: the CP answers
			// 409 for one without, or asleep, saying when to ask again (older CPs
			// answer 502); one the agent has not used yet answers that it is not
			// running. A CP this cannot reach gets none either.
			const sessionKey = `${base.href}\n${orgId}\n${sessionId}`;
			const now = Date.now();
			// Forget sessions whose wait is over, so closed ones do not pile up.
			for (const [key, { until }] of notConnectedUntil) if (until <= now) notConnectedUntil.delete(key);
			if (startBrowser !== true && notConnectedUntil.has(sessionKey)) return "";
			const token = await bearer();
			if (!token) return "";
			const probe = await fetch(cpUrl(target, "stats"), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8_000) })
				.catch(() => null);
			if (probe?.status === 409) {
				const wait = { until: Date.now() + retryAfterMs(probe.headers.get("retry-after")) };
				notConnectedUntil.set(sessionKey, wait);
				if (await workerReconnecting(probe)) {
					if (notConnectedUntil.get(sessionKey) === wait) notConnectedUntil.delete(sessionKey);
					return startBrowser === true ? "" : "reconnecting";
				}
			} else {
				notConnectedUntil.delete(sessionKey);
			}
			if (startBrowser === true && probe?.status === 403) {
				await probe.body?.cancel().catch(() => undefined);
				return "forbidden";
			}
			if (startBrowser === true && probe?.ok) await probe.body?.cancel().catch(() => undefined);
			else if (!(await agentBrowserRunning(probe))) return "";
			const key = await loadKey();
			const { port, hosts } = await running(key);
			// Its own origin per session, unguessable without the secret.
			const host = `ao-preview-${createHmac("sha256", key).update(`agent\n${orgId}\n${sessionId}`).digest("hex").slice(0, 32)}.localhost`;
			hosts.set(host, target);
			return agentViewerUrl(host, port);
		},
		isAgentBrowserUrl: (url) => {
			try {
				const parsed = new URL(url);
				return live !== undefined && parsed.protocol === "https:" && parsed.port === String(live.port) &&
					parsed.pathname === "/v/cdp" && live.hosts.has(parsed.hostname);
			} catch {
				return false;
			}
		},
		close: async () => {
			const closing = current;
			current = undefined;
			live = undefined;
			if (closing) for (const listener of disconnected) listener(undefined, true);
			await (await closing?.catch(() => undefined))?.stop();
		},
	};
}

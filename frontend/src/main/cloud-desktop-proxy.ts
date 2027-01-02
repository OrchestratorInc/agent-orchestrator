import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { HOP_BY_HOP_HEADERS } from "./agent-viewer";
import { getCloudAccessToken } from "./cloud-auth";
import { sameControlPlaneUrl, type ControlPlaneUrlResolver } from "./cloud-control-plane-url";
import { parseCloudBaseUrl } from "./cloud-cp-proxy";

export type CloudDesktopEndpoint = {
	httpUrl: string;
	wsUrl: string;
	/** Prefix of the stream of a private sign-in window; the sign-in's id follows. */
	signInWsUrl: string;
};

export type CloudDesktopProxyOptions = {
	routeTimeoutsMs?: Partial<Record<"stats" | "start" | "screenshot" | "v/desktop", number>>;
	/**
	 * The app renderer's origin. When set, only it may call the proxy: CORS
	 * answers name it instead of `*`, and a request or stream upgrade from any
	 * other origin, or with none, is refused. The panel's requests always carry
	 * it, being cross-origin to 127.0.0.1; an `<img>` or a navigation from a page
	 * in the Browser panel carries none.
	 */
	rendererOrigin?: string;
};

export type CloudDesktopProxy = {
	desktopEndpoint: (baseUrl: unknown, orgId: unknown, sessionId: unknown) => Promise<CloudDesktopEndpoint | null>;
	close: () => Promise<void>;
};

type SessionTarget = {
	base: URL;
	orgId: string;
	sessionId: string;
};

type RunningProxy = {
	port: number;
	secret: string;
	targets: Map<string, SessionTarget>;
	stop: () => Promise<void>;
};

const ID = /^[\w-]{1,128}$/;
const SIGN_IN_STREAM_TAIL = /^ws\/sign-ins\/([\w-]{1,128})$/;
const ALLOWED_GET_TAILS = /^(?:stats|screenshot|v\/desktop)$/;
const DEFAULT_ROUTE_TIMEOUTS_MS: Record<"stats" | "start" | "screenshot" | "v/desktop", number> = {
	stats: 10_000,
	start: 25_000,
	screenshot: 15_000,
	"v/desktop": 10_000,
};
const STRIP_REQUEST_HEADERS = new Set(["host", "origin", "cookie", "authorization", "proxy-authorization", "x-ao-desktop-role", ...HOP_BY_HOP_HEADERS]);
const STRIP_RESPONSE_HEADERS = new Set([...HOP_BY_HOP_HEADERS, "set-cookie", "access-control-allow-origin", "access-control-allow-credentials"]);

function cpDesktopUrl(target: SessionTarget, tail: string, search = ""): URL {
	const basePath = target.base.pathname.replace(/\/+$/, "");
	const signIn = SIGN_IN_STREAM_TAIL.exec(tail)?.[1];
	const path = signIn ? `sign-ins/${signIn}/stream` : `desktop/${tail}`;
	return new URL(`${target.base.origin}${basePath}/api/cloud/v1/orgs/${encodeURIComponent(target.orgId)}/sessions/${encodeURIComponent(target.sessionId)}/${path}${search}`);
}

function isTransmittableCloseCode(code: number): boolean {
	return (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999);
}

function safeEqual(a: string, b: string): boolean {
	const ab = Buffer.from(a);
	const bb = Buffer.from(b);
	return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Largest message the panel may send: input, paste text and acks are small. */
const PANEL_MAX_PAYLOAD = 1 << 20;
/** Largest message the desktop may send: one full-screen JPEG frame. */
const DESKTOP_MAX_PAYLOAD = 16 << 20;
/** Unsent bytes queued for one side before reading from the other pauses. */
const BUFFER_HIGH = 8 << 20;

/**
 * Forwards from's messages to to. While to has more than BUFFER_HIGH bytes
 * unsent, from is paused, so a slow side can't grow the main process's memory.
 */
function pipeSocket(from: WebSocket, to: WebSocket): void {
	from.on("message", (data, isBinary) => {
		if (to.readyState !== WebSocket.OPEN) return;
		to.send(data, { binary: isBinary }, () => {
			if (from.isPaused && to.bufferedAmount < BUFFER_HIGH / 2) from.resume();
		});
		if (to.bufferedAmount > BUFFER_HIGH) from.pause();
	});
}

/** The Origin a page loaded from url sends; URL.origin is "null" for a custom scheme such as app://renderer. */
export function rendererOriginOf(url: string): string {
	const parsed = new URL(url);
	return `${parsed.protocol}//${parsed.host}`;
}

/**
 * Loopback HTTP + WebSocket proxy fronting AO Cloud sessions' virtual desktops.
 * Keeps the user's Cloud bearer token in the main process and binds each
 * registered session to an unguessable per-launch path token on 127.0.0.1.
 */
export function createCloudDesktopProxy(
	getDataDir: () => string,
	controlPlaneUrl?: ControlPlaneUrlResolver,
	options?: CloudDesktopProxyOptions,
): CloudDesktopProxy {
	const routeTimeoutsMs = { ...DEFAULT_ROUTE_TIMEOUTS_MS, ...options?.routeTimeoutsMs };
	const rendererOrigin = options?.rendererOrigin;
	const allowOrigin = rendererOrigin ?? "*";
	const originAllowed = (origin: string | undefined): boolean => !rendererOrigin || origin === rendererOrigin;
	const bearer = async (): Promise<string | null> => (await getCloudAccessToken(getDataDir()).catch(() => null)) || null;
	const targetIsConfigured = async (base: URL): Promise<boolean> => {
		if (!controlPlaneUrl) return true;
		const configured = await controlPlaneUrl();
		return configured !== null && sameControlPlaneUrl(base.href, configured);
	};
	let current: Promise<RunningProxy> | undefined;
	const sessionTokens = new Map<string, string>();

	const start = async (): Promise<RunningProxy> => {
		const secret = randomBytes(24).toString("hex");
		const targets = new Map<string, SessionTarget>();
		const sockets = new Set<Socket>();
		// The panel sends only small control messages (input, paste, acks).
		const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: PANEL_MAX_PAYLOAD });

		const parsePath = (rawUrl: string | undefined) => {
			if (!rawUrl?.startsWith("/")) return null;
			const parsed = new URL(`http://127.0.0.1${rawUrl}`);
			const parts = parsed.pathname.split("/").filter(Boolean);
			if (parts.length < 3) return null;
			const [tok, sessionKey, ...rest] = parts;
			if (!safeEqual(tok, secret)) return null;
			const target = targets.get(sessionKey);
			if (!target) return null;
			return { target, tail: rest.join("/"), search: parsed.search };
		};

		const answerJson = (res: ServerResponse, status: number, error: string): void => {
			res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": allowOrigin, vary: "origin" });
			res.end(JSON.stringify({ error }));
		};

		const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
			if (req.method === "OPTIONS") {
				if (rendererOrigin && req.headers.origin !== rendererOrigin) return answerJson(res, 403, "cloud desktop origin mismatch");
				res.writeHead(204, {
					"access-control-allow-origin": allowOrigin,
					vary: "origin",
					"access-control-allow-methods": "GET, POST, OPTIONS",
					"access-control-allow-headers": "content-type",
				});
				res.end();
				return;
			}
			const found = parsePath(req.url);
			const allowed = found && ((req.method === "GET" && ALLOWED_GET_TAILS.test(found.tail)) || (req.method === "POST" && found.tail === "start"));
			if (!found || !allowed) return answerJson(res, 404, "unknown cloud desktop path");
			if (!originAllowed(req.headers.origin)) return answerJson(res, 403, "cloud desktop origin mismatch");

			let proxied: ClientRequest | undefined;
			let aborted = false;
			res.once("close", () => {
				aborted = !res.writableEnded;
				if (aborted) proxied?.destroy();
			});

			const token = await bearer();
			if (aborted) return;
			if (!token) return answerJson(res, 401, "no Orchestrator Cloud session");
			const configured = await targetIsConfigured(found.target.base);
			if (aborted) return;
			if (!configured) return answerJson(res, 502, "Orchestrator Cloud desktop unreachable");

			const headers: OutgoingHttpHeaders = {};
			for (const [name, value] of Object.entries(req.headers)) {
				if (!STRIP_REQUEST_HEADERS.has(name.toLowerCase())) headers[name] = value;
			}
			headers.authorization = `Bearer ${token}`;

			const url = cpDesktopUrl(found.target, found.tail, found.search);
			const deadlineMs = routeTimeoutsMs[found.tail as keyof typeof DEFAULT_ROUTE_TIMEOUTS_MS] ?? DEFAULT_ROUTE_TIMEOUTS_MS.stats;
			let timedOut = false;
			let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
			const clearDeadline = () => {
				if (deadlineTimer !== undefined) {
					clearTimeout(deadlineTimer);
					deadlineTimer = undefined;
				}
			};
			const fail = (error: Error): void => {
				clearDeadline();
				if (aborted) return;
				if (res.headersSent) res.destroy(error);
				else answerJson(res, timedOut ? 504 : 502, timedOut ? "Orchestrator Cloud desktop request timed out" : "Orchestrator Cloud desktop unreachable");
			};

			proxied = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, { method: req.method, headers }, (upstream) => {
				const status = upstream.statusCode ?? 502;
				const out: OutgoingHttpHeaders = {};
				for (const [name, value] of Object.entries(upstream.headers)) {
					if (!STRIP_RESPONSE_HEADERS.has(name.toLowerCase())) out[name] = value;
				}
				out["access-control-allow-origin"] = allowOrigin;
				out["access-control-expose-headers"] = "retry-after";
				out.vary = "origin";
				res.writeHead(status, out);
				upstream.once("end", clearDeadline);
				upstream.once("close", clearDeadline);
				upstream.on("error", () => {
					clearDeadline();
					res.destroy();
				});
				upstream.pipe(res);
			});
			deadlineTimer = setTimeout(() => {
				timedOut = true;
				proxied?.destroy(new AoError("CLOUD_DESKTOP_TIMEOUT", "cloud desktop request timed out"));
			}, deadlineMs);
			res.once("close", clearDeadline);
			proxied.on("error", fail);
			req.pipe(proxied);
		};

		const handleUpgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
			const found = parsePath(req.url);
			if (!found || (found.tail !== "ws/desktop" && !SIGN_IN_STREAM_TAIL.test(found.tail))) return void socket.destroy();
			if (!originAllowed(req.headers.origin)) return void socket.destroy();
			const token = await bearer();
			if (!token || !(await targetIsConfigured(found.target.base)) || socket.destroyed) return void socket.destroy();

			const url = cpDesktopUrl(found.target, found.tail, found.search);
			url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
			const upstream = new WebSocket(url, {
				headers: { authorization: `Bearer ${token}` },
				perMessageDeflate: false,
				handshakeTimeout: 10_000,
				maxPayload: DESKTOP_MAX_PAYLOAD,
			});
			let client: WebSocket | undefined;
			upstream.on("error", () => undefined);
			const abandon = () => upstream.terminate();
			socket.once("close", abandon);
			upstream.once("close", (code, reason) => {
				if (client && client.readyState === WebSocket.OPEN) {
					if (isTransmittableCloseCode(code)) {
						client.close(code, reason.toString());
					} else {
						client.close();
					}
				} else {
					socket.destroy();
				}
			});
			upstream.once("open", () => {
				socket.off("close", abandon);
				if (socket.destroyed) return void upstream.terminate();
				wss.handleUpgrade(req, socket, head, (accepted) => {
					client = accepted;
					accepted.on("error", () => undefined);
					pipeSocket(accepted, upstream);
					pipeSocket(upstream, accepted);
					accepted.once("close", () => upstream.close());
				});
			});
		};

		const server: Server = createServer();
		server.on("connection", (socket: Socket) => {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
		});
		server.on("request", (req, res) => void handleRequest(req, res).catch(() => res.destroy()));
		server.on("upgrade", (req, socket, head) => void handleUpgrade(req, socket, head).catch(() => socket.destroy()));

		const port = await new Promise<number>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve((server.address() as AddressInfo).port);
			});
		});

		return {
			port,
			secret,
			targets,
			stop: () => new Promise<void>((resolve) => {
				targets.clear();
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
		};
	};

	const ensureRunning = (): Promise<RunningProxy> => {
		if (!current) {
			const opening = start();
			current = opening;
			opening.catch(() => {
				if (current === opening) current = undefined;
			});
		}
		return current;
	};

	return {
		desktopEndpoint: async (baseUrl, orgId, sessionId) => {
			const base = parseCloudBaseUrl(baseUrl);
			if (typeof orgId !== "string" || typeof sessionId !== "string" || !ID.test(orgId) || !ID.test(sessionId)) {
				throw new AoError("CLOUD_DESKTOP_INVALID_SESSION", "invalid cloud desktop session");
			}
			if (!(await targetIsConfigured(base))) return null;
			const token = await bearer();
			if (!token) return null;

			const running = await ensureRunning();
			const mapKey = `${base.href}\n${orgId}\n${sessionId}`;
			let sessionKey = sessionTokens.get(mapKey);
			if (!sessionKey) {
				sessionKey = randomBytes(12).toString("hex");
				sessionTokens.set(mapKey, sessionKey);
			}
			running.targets.set(sessionKey, { base, orgId, sessionId });
			const prefix = `/${running.secret}/${sessionKey}`;
			return {
				httpUrl: `http://127.0.0.1:${running.port}${prefix}`,
				wsUrl: `ws://127.0.0.1:${running.port}${prefix}/ws/desktop`,
				signInWsUrl: `ws://127.0.0.1:${running.port}${prefix}/ws/sign-ins/`,
			};
		},
		close: async () => {
			const closing = current;
			current = undefined;
			sessionTokens.clear();
			await (await closing?.catch(() => undefined))?.stop();
		},
	};
}

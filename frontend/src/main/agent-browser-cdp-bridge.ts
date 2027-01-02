import { randomBytes, randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer, type RawData } from "ws";

const MAX_CDP_COMMAND_BYTES = 1 << 20;

import type {
	AgentBrowserDebugger,
	AgentBrowserTarget,
	AgentBrowserTargetProvider,
} from "./browser-host/engine-contract";

export type {
	AgentBrowserDebugger,
	AgentBrowserTarget,
	AgentBrowserTargetProvider,
};

type CDPRequest = {
	id: number;
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
};

type ConnectionContext = {
	socket: WebSocket;
	discoveredTargets: Map<string, TargetMetadata> | null;
};

type TargetMetadata = Pick<AgentBrowserTarget, "title" | "url"> & { targetId: string };

type AttachedTarget = {
	targetId: string;
	connection: ConnectionContext;
	protocolSessionId?: string;
	chromiumChildSessionIds: Set<string>;
};

/**
 * One physical Electron debugger attachment can serve multiple logical CDP
 * clients from the restricted agent-browser daemon. Detaching one logical
 * client must not detach the underlying page debugger while another remains.
 */
type PhysicalTargetAttachment = {
	targetId: string;
	debugger: AgentBrowserDebugger;
	clients: Map<string, AttachedTarget>;
	messageListener: (...args: unknown[]) => void;
	detachListener: (...args: unknown[]) => void;
	ownedDebugger: boolean;
	/** Chromium sessions ("" is the page) whose Runtime domain a client enabled. */
	runtimeSessions: Set<string>;
	/** Runtime is disabled between AO commands; the next command re-enables it. */
	quiet: boolean;
	waking?: Promise<void>;
	/** Chromium answers no Runtime command while a page dialog is open. */
	dialogOpen: boolean;
	dialogWaiters: Set<() => void>;
	/** Failers for commands still awaiting Chromium, by child session (OOPIF or worker). */
	pendingChildCommands: Map<string, Set<(error: Error) => void>>;
};

// An enabled Runtime domain is visible to pages (console serialization makes
// heavy logging measurably slower), and bot managers such as Cloudflare
// Turnstile score it as automation. Keep it on only while an AO command runs.
// Emulated viewports are visible too (innerWidth no longer matches the window),
// and AO's own live viewport must not be cleared by a client.
const IDLE_QUIET_DELAY_MS = 250;
const SWALLOWED_TARGET_METHODS = new Set([
	"Emulation.setDeviceMetricsOverride",
	"Emulation.clearDeviceMetricsOverride",
	"Page.bringToFront",
]);

export class AgentBrowserCDPBridge {
	private readonly server: WebSocketServer;
	private readonly pathToken = randomBytes(32).toString("base64url");
	private readonly attached = new Map<string, AttachedTarget>();
	private readonly physical = new Map<string, PhysicalTargetAttachment>();
	private readonly connections = new Set<ConnectionContext>();
	private activeCommands = 0;
	private seenCommand = false;
	private idleQuietTimer?: ReturnType<typeof setTimeout>;
	private endpoint = "";

	constructor(private readonly targets: AgentBrowserTargetProvider) {
		this.server = new WebSocketServer({
			host: "127.0.0.1",
			port: 0,
			path: `/${this.pathToken}`,
			maxPayload: MAX_CDP_COMMAND_BYTES,
		});
	}

	async start(): Promise<string> {
		if (this.endpoint) return this.endpoint;
		await new Promise<void>((resolve, reject) => {
			this.server.once("listening", resolve);
			this.server.once("error", reject);
		});
		const address = this.server.address();
		if (!address || typeof address === "string") {
			throw new Error("Unable to determine agent-browser CDP bridge address");
		}
		this.endpoint = `ws://127.0.0.1:${address.port}/${this.pathToken}`;
		this.server.on("connection", (socket) => {
			this.handleConnection(socket, { socket, discoveredTargets: null });
		});
		return this.endpoint;
	}

	hasClient(): boolean {
		for (const connection of this.connections) {
			if (connection.socket.readyState === WebSocket.OPEN) return true;
		}
		return false;
	}

	async close(): Promise<void> {
		clearTimeout(this.idleQuietTimer);
		for (const sessionId of [...this.attached.keys()]) this.detachTarget(sessionId);
		for (const socket of this.server.clients) socket.close(1001, "Orchestrator browser session closed");
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
		this.physical.clear();
		this.connections.clear();
		this.endpoint = "";
	}

	/** An AO command is about to run: re-enable Runtime where clients want it. */
	async beginCommand(): Promise<void> {
		this.seenCommand = true;
		this.activeCommands += 1;
		clearTimeout(this.idleQuietTimer);
		await Promise.all([...this.physical.values()].map((physical) => this.wake(physical)));
	}

	/** An AO command finished: once none remain, hide Runtime from pages. */
	async endCommand(): Promise<void> {
		this.activeCommands = Math.max(0, this.activeCommands - 1);
		if (this.activeCommands > 0) return;
		await Promise.all([...this.physical.values()].map((physical) => this.quiet(physical)));
	}

	/**
	 * The native daemon can also talk between AO commands, for example to attach
	 * to a new popup. Anything that turned Runtime on then goes quiet again.
	 */
	private scheduleIdleQuiet(): void {
		if (!this.seenCommand || this.activeCommands > 0) return;
		clearTimeout(this.idleQuietTimer);
		this.idleQuietTimer = setTimeout(() => {
			for (const physical of this.physical.values()) void this.quiet(physical);
		}, IDLE_QUIET_DELAY_MS);
	}

	/** Resolves with the work, or at once when a page dialog is or gets in its way. */
	private async unlessDialog(physical: PhysicalTargetAttachment, work: () => Promise<unknown>): Promise<void> {
		if (physical.dialogOpen) return;
		let opened = () => {};
		const dialog = new Promise<void>((resolve) => {
			opened = resolve;
			physical.dialogWaiters.add(opened);
		});
		try {
			await Promise.race([work(), dialog]);
		} finally {
			physical.dialogWaiters.delete(opened);
		}
	}

	private noteDialog(physical: PhysicalTargetAttachment, open: boolean): void {
		physical.dialogOpen = open;
		if (open) for (const opened of physical.dialogWaiters) opened();
		else this.scheduleIdleQuiet();
	}

	private quiet(physical: PhysicalTargetAttachment): Promise<void> {
		return this.unlessDialog(physical, () => this.disableRuntime(physical));
	}

	private async disableRuntime(physical: PhysicalTargetAttachment): Promise<void> {
		await physical.waking;
		if (physical.quiet || physical.runtimeSessions.size === 0 || this.activeCommands > 0) return;
		physical.quiet = true;
		await Promise.all(
			[...physical.runtimeSessions].map((sessionId) =>
				(sessionId
					? this.sendToSession(physical, physical.debugger, "Runtime.disable", {}, sessionId)
					: Promise.resolve(physical.debugger.sendCommand("Runtime.disable"))
				).catch(() => physical.runtimeSessions.delete(sessionId)),
			),
		);
	}

	/**
	 * Electron never settles a debugger command addressed to a child session
	 * (a cross-origin iframe or worker) that detaches before it answers. Ad
	 * frames do that constantly, and agent-browser then waits its fixed 30 s
	 * CDP timeout before running the next command. Fail such a command as soon
	 * as Chromium reports the detach instead.
	 */
	private sendToSession(
		physical: PhysicalTargetAttachment | undefined,
		debug: AgentBrowserDebugger,
		method: string,
		params: Record<string, unknown> | undefined,
		chromiumSessionId: string | undefined,
	): Promise<unknown> {
		if (!chromiumSessionId) return Promise.resolve(debug.sendCommand(method, params));
		const sent = Promise.resolve(debug.sendCommand(method, params, chromiumSessionId));
		if (!physical) return sent;
		return new Promise((resolve, reject) => {
			let failers = physical.pendingChildCommands.get(chromiumSessionId);
			if (!failers) {
				failers = new Set();
				physical.pendingChildCommands.set(chromiumSessionId, failers);
			}
			const settled = () => {
				const current = physical.pendingChildCommands.get(chromiumSessionId);
				current?.delete(fail);
				if (current?.size === 0) physical.pendingChildCommands.delete(chromiumSessionId);
			};
			const fail = (error: Error) => {
				settled();
				reject(error);
			};
			failers.add(fail);
			sent.then(
				(result) => {
					settled();
					resolve(result);
				},
				(error: unknown) => {
					settled();
					reject(error);
				},
			);
		});
	}

	private failDetachedSession(physical: PhysicalTargetAttachment, chromiumSessionId: string): void {
		const failers = physical.pendingChildCommands.get(chromiumSessionId);
		if (!failers) return;
		physical.pendingChildCommands.delete(chromiumSessionId);
		const error = new Error(`Target closed: CDP session ${chromiumSessionId} detached`);
		for (const fail of [...failers]) fail(error);
	}

	private wake(physical: PhysicalTargetAttachment): Promise<void> {
		return this.unlessDialog(physical, () => this.enableRuntime(physical));
	}

	private enableRuntime(physical: PhysicalTargetAttachment): Promise<void> {
		if (!physical.quiet) return physical.waking ?? Promise.resolve();
		physical.quiet = false;
		physical.waking = (async () => {
			for (const sessionId of [...physical.runtimeSessions]) {
				// A frame that detached while an earlier one woke is gone: its detach
				// already passed, so nothing would ever fail a command sent to it.
				if (!physical.runtimeSessions.has(sessionId)) continue;
				// Contexts created or destroyed while Runtime was off were never
				// reported. Clear them the way a navigation does; enabling Runtime
				// then reports every live context afresh.
				physical.messageListener(undefined, "Runtime.executionContextsCleared", {}, sessionId || undefined);
				try {
					await (sessionId
						? this.sendToSession(physical, physical.debugger, "Runtime.enable", {}, sessionId)
						: physical.debugger.sendCommand("Runtime.enable"));
				} catch {
					// The child frame went away while Runtime was off.
					physical.runtimeSessions.delete(sessionId);
				}
			}
		})().finally(() => {
			physical.waking = undefined;
		});
		return physical.waking;
	}

	reconcileTargets(): void {
		const targets = this.listTargets();
		const currentIds = new Set(targets.map((target) => target.id));
		for (const [sessionId, attached] of this.attached) {
			if (!currentIds.has(attached.targetId)) this.detachTarget(sessionId);
		}
		for (const connection of this.connections) this.reconcileConnection(connection, targets);
	}

	private reconcileConnection(connection: ConnectionContext, targets: AgentBrowserTarget[]): void {
		const known = connection.discoveredTargets;
		if (!known) return;
		for (const target of targets) {
			const current = { targetId: target.id, title: target.title, url: target.url || "about:blank" };
			const previous = known.get(target.id);
			if (!previous || previous.title !== current.title || previous.url !== current.url) {
				known.set(target.id, current);
				this.send(connection.socket, {
					method: previous ? "Target.targetInfoChanged" : "Target.targetCreated",
					params: { targetInfo: this.targetInfo(target) },
				});
			}
		}
		const currentIds = new Set(targets.map((target) => target.id));
		for (const targetId of known.keys()) {
			if (currentIds.has(targetId)) continue;
			known.delete(targetId);
			this.send(connection.socket, { method: "Target.targetDestroyed", params: { targetId } });
		}
	}

	private handleConnection(socket: WebSocket, connection: ConnectionContext): void {
		this.connections.add(connection);
		socket.on("message", (data) => {
			// CDP correlates responses by request id and permits them to complete out
			// of order. Do not serialize independent Page/DOM/Runtime/Network requests.
			void this.handleMessage(connection, data).catch(() => undefined);
		});
		socket.on("close", () => {
			this.connections.delete(connection);
			for (const [sessionId, attached] of this.attached) {
				if (attached.connection.socket === socket) this.detachTarget(sessionId);
			}
		});
	}

	private async handleMessage(connection: ConnectionContext, raw: RawData): Promise<void> {
		let request: CDPRequest;
		try {
			request = JSON.parse(raw.toString()) as CDPRequest;
		} catch {
			return;
		}
		if (!Number.isInteger(request.id) || typeof request.method !== "string") return;
		try {
			// Browser-level target management stays on the unscoped connection;
			// page commands require a session created by Target.attachToTarget.
			const result = request.sessionId
				? await this.forwardTargetCommand(connection, request)
				: await this.handleBrowserCommand(connection, request);
			this.send(connection.socket, {
				id: request.id,
				result: result ?? {},
				...(request.sessionId ? { sessionId: request.sessionId } : {}),
			});
		} catch (error) {
			this.send(connection.socket, {
				id: request.id,
				error: {
					code: -32000,
					message: error instanceof Error ? error.message : "CDP command failed",
				},
				...(request.sessionId ? { sessionId: request.sessionId } : {}),
			});
		}
	}

	private async handleBrowserCommand(connection: ConnectionContext, request: CDPRequest): Promise<unknown> {
		const params = request.params ?? {};
		switch (request.method) {
			case "Browser.getVersion":
				return {
					protocolVersion: "1.3",
					product: `Chrome/${process.versions.chrome ?? "0"}`,
					revision: "",
					userAgent: "Orchestrator agent-browser bridge",
					jsVersion: process.versions.v8 ?? "",
				};
			case "Target.setDiscoverTargets": {
				if (params.discover === true) {
					connection.discoveredTargets ??= new Map();
					this.reconcileConnection(connection, this.listTargets());
				} else {
					connection.discoveredTargets = null;
				}
				return {};
			}
			case "Target.setAutoAttach": {
				return {};
			}
			case "Target.getTargets":
				return { targetInfos: this.listTargets().map((target) => this.targetInfo(target)) };
			case "Target.getTargetInfo": {
				const target = this.requireTarget(optionalString(params.targetId) ?? this.listTargets()[0]?.id);
				return { targetInfo: this.targetInfo(target) };
			}
			case "Target.attachToTarget": {
				const target = this.requireTarget(optionalString(params.targetId));
				const sessionId = this.attachTarget(connection, target);
				this.send(connection.socket, {
					method: "Target.attachedToTarget",
					params: {
						sessionId,
						targetInfo: this.targetInfo(target),
						waitingForDebugger: false,
					},
				});
				return { sessionId };
			}
			case "Target.detachFromTarget": {
				const sessionId = optionalString(params.sessionId);
				if (sessionId) {
					const attached = this.attached.get(sessionId);
					if (attached && attached.connection.socket !== connection.socket) {
						throw new Error("Target session belongs to another CDP client");
					}
					this.detachTarget(sessionId);
				}
				return {};
			}
			case "Target.sendMessageToTarget": {
				const sessionId = optionalString(params.sessionId);
				const encoded = optionalString(params.message);
				if (!sessionId || !encoded) throw new Error("Target.sendMessageToTarget requires sessionId and message");
				let nested: CDPRequest;
				try {
					nested = JSON.parse(encoded) as CDPRequest;
				} catch {
					throw new Error("Target.sendMessageToTarget message must be valid JSON");
				}
				if (typeof nested.method !== "string") throw new Error("Target message method is required");
				return this.forwardTargetCommand(connection, { ...nested, sessionId });
			}
			case "Target.createTarget": {
				const url = safeNavigationURL(optionalString(params.url) ?? "about:blank");
				const target = await this.targets.createTarget(url);
				this.reconcileTargets();
				return { targetId: target.id };
			}
			case "Target.activateTarget": {
				const target = this.requireTarget(optionalString(params.targetId));
				await this.targets.activateTarget(target.id);
				return {};
			}
			case "Target.closeTarget": {
				const target = this.requireTarget(optionalString(params.targetId));
				for (const [sessionId, attached] of this.attached) {
					if (attached.targetId === target.id) this.detachTarget(sessionId, false);
				}
				await this.targets.closeTarget(target.id);
				this.reconcileTargets();
				return { success: true };
			}
			case "Browser.getWindowForTarget":
				return { windowId: 1, bounds: { left: 0, top: 0, width: 1280, height: 720, windowState: "normal" } };
			case "Schema.getDomains":
				return { domains: [] };
			case "Browser.close":
				throw new Error("Browser.close is not permitted for Orchestrator-owned previews");
			default:
				throw new Error(`Unsupported browser-level CDP method: ${request.method}`);
		}
	}

	private attachTarget(connection: ConnectionContext, target: AgentBrowserTarget): string {
		const sessionId = `ao-${randomUUID()}`;
		const physical = this.ensurePhysical(target);
		const client: AttachedTarget = {
			targetId: target.id,
			connection,
			protocolSessionId: sessionId,
			chromiumChildSessionIds: new Set(),
		};
		physical.clients.set(sessionId, client);
		this.attached.set(sessionId, client);
		return sessionId;
	}

	private async forwardTargetCommand(connection: ConnectionContext, request: CDPRequest): Promise<unknown> {
		const requestedSessionId = request.sessionId!;
		let attached = this.attached.get(requestedSessionId);
		let chromiumSessionId: string | undefined;
		if (attached && attached.connection.socket !== connection.socket) {
			throw new Error("Target session belongs to another CDP client");
		}
		if (!attached) {
			attached = [...this.attached.values()].find(
				(candidate) =>
					candidate.connection.socket === connection.socket &&
					candidate.chromiumChildSessionIds.has(requestedSessionId),
			);
			chromiumSessionId = attached ? requestedSessionId : undefined;
		}
		if (!attached) throw new Error("Unknown or expired target session");
		const target = this.requireTarget(attached.targetId);
		assertSafeTargetMethod(request.method, request.params);
		if (SWALLOWED_TARGET_METHODS.has(request.method)) return {};
		const physical = this.physical.get(target.id);
		if (physical) await this.wake(physical);
		try {
			const result = await this.sendToSession(
				physical,
				target.debugger,
				request.method,
				request.params,
				chromiumSessionId,
			);
			if (physical && request.method === "Runtime.enable") physical.runtimeSessions.add(chromiumSessionId ?? "");
			if (physical && request.method === "Runtime.disable") physical.runtimeSessions.delete(chromiumSessionId ?? "");
			return result;
		} finally {
			this.scheduleIdleQuiet();
		}
	}

	private ensurePhysical(target: AgentBrowserTarget): PhysicalTargetAttachment {
		const existing = this.physical.get(target.id);
		if (existing) return existing;
		const ownedDebugger = !target.debugger.isAttached();
		if (ownedDebugger) target.debugger.attach("1.3");
		const physical: PhysicalTargetAttachment = {
			targetId: target.id,
			debugger: target.debugger,
			clients: new Map(),
			messageListener: () => undefined,
			detachListener: () => undefined,
			ownedDebugger,
			runtimeSessions: new Set(),
			quiet: false,
			dialogOpen: false,
			dialogWaiters: new Set(),
			pendingChildCommands: new Map(),
		};
		physical.messageListener = (...args: unknown[]) => {
			const method = typeof args[1] === "string" ? args[1] : "";
			if (!method) return;
			const params = isRecord(args[2]) ? args[2] : {};
			const chromiumSessionId = optionalString(args[3]);
			if (method === "Page.javascriptDialogOpening") this.noteDialog(physical, true);
			if (method === "Page.javascriptDialogClosed") this.noteDialog(physical, false);
			if (method === "Page.frameNavigated" && physical.dialogOpen && isRecord(params.frame) && !params.frame.parentId) {
				// The dialog went away with its page, which Chromium does not report.
				physical.messageListener(undefined, "Page.javascriptDialogClosed", { result: false, userInput: "" });
			}
			const detachedSessionId = optionalString(params.sessionId);
			if (method === "Target.detachedFromTarget" && detachedSessionId) {
				physical.runtimeSessions.delete(detachedSessionId);
				this.failDetachedSession(physical, detachedSessionId);
			}
			for (const client of physical.clients.values()) {
				const eventSessionId = client.protocolSessionId
					? chromiumSessionId && client.chromiumChildSessionIds.has(chromiumSessionId)
						? chromiumSessionId
						: client.protocolSessionId
					: chromiumSessionId;
				this.send(client.connection.socket, {
					method,
					params,
					...(eventSessionId ? { sessionId: eventSessionId } : {}),
				});
				const childSessionId = optionalString(params.sessionId);
				if (method === "Target.attachedToTarget" && childSessionId) {
					client.chromiumChildSessionIds.add(childSessionId);
				} else if (method === "Target.detachedFromTarget" && childSessionId) {
					client.chromiumChildSessionIds.delete(childSessionId);
				}
			}
		};
		physical.detachListener = () => {
			for (const client of physical.clients.values()) {
				this.send(client.connection.socket, {
					method: "Inspector.detached",
					params: { reason: "Orchestrator page debugger was released" },
					...(client.protocolSessionId ? { sessionId: client.protocolSessionId } : {}),
				});
				if (client.protocolSessionId) this.attached.delete(client.protocolSessionId);
				client.connection.socket.close(1012, "Orchestrator page debugger was released");
			}
			physical.clients.clear();
			this.physical.delete(target.id);
		};
		target.debugger.on("message", physical.messageListener);
		target.debugger.on("detach", physical.detachListener);
		this.physical.set(target.id, physical);
		return physical;
	}

	private listTargets(): AgentBrowserTarget[] {
		return this.targets.listTargets();
	}

	private requireTarget(targetId: string | undefined): AgentBrowserTarget {
		if (!targetId) throw new Error("targetId is required");
		const target = this.listTargets().find((candidate) => candidate.id === targetId);
		if (!target) throw new Error("Target is outside this worker");
		return target;
	}

	private targetInfo(target: AgentBrowserTarget): Record<string, unknown> {
		return {
			targetId: target.id,
			type: "page",
			title: target.title,
			url: target.url || "about:blank",
			attached: this.physical.has(target.id),
			canAccessOpener: false,
		};
	}

	private detachTarget(sessionId: string, detachDebugger = true): void {
		const attached = this.attached.get(sessionId);
		if (!attached) return;
		this.attached.delete(sessionId);
		const physical = this.physical.get(attached.targetId);
		physical?.clients.delete(sessionId);
		if (physical) this.detachPhysicalIfUnused(physical, detachDebugger);
	}

	private detachPhysicalIfUnused(physical: PhysicalTargetAttachment, detachDebugger: boolean): void {
		if (physical.clients.size > 0) return;
		this.physical.delete(physical.targetId);
		physical.debugger.off?.("message", physical.messageListener);
		physical.debugger.off?.("detach", physical.detachListener);
		if (detachDebugger && physical.ownedDebugger && physical.debugger.isAttached()) {
			try {
				physical.debugger.detach();
			} catch {
				// Electron may already be tearing the WebContents down.
			}
		}
	}

	private send(socket: WebSocket, message: unknown): void {
		if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
	}
}

function assertSafeTargetMethod(method: string, params: Record<string, unknown> | undefined): void {
	if (method === "Page.navigate") safeNavigationURL(optionalString(params?.url) ?? "");
	if (
		method === "Browser.close" ||
		method === "Browser.setDownloadBehavior" ||
		method === "Page.close" ||
		method === "Page.setDownloadBehavior" ||
		method === "Page.printToPDF" ||
		method === "DOM.setFileInputFiles" ||
		method.startsWith("Fetch.") ||
		method.startsWith("Storage.") ||
		method === "Network.getAllCookies" ||
		method === "Network.getCookies" ||
		method === "Network.setCookie" ||
		method === "Network.setCookies" ||
		method === "Network.clearBrowserCookies"
	) {
		throw new Error(`CDP method is not permitted by Orchestrator: ${method}`);
	}
}

function safeNavigationURL(raw: string): string {
	if (raw === "about:blank") return raw;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error("Navigation requires an explicit HTTP(S) URL");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`Navigation scheme is not permitted: ${url.protocol}`);
	}
	return url.href;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

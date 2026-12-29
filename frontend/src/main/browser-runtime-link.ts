import net from "node:net";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { HANDSHAKE_CLOSED_BEFORE_ACCEPT } from "../shared/daemon-takeover";
import type { BrowserRuntimeState } from "./browser-view-host";

// v3 answers broker liveness pings. v4 adds the `run` command.
const PROTOCOL_VERSION = 4;
const FALLBACK_PROTOCOL_VERSION = 3;
const BACKOFF_INIT_MS = 200;
const BACKOFF_MAX_MS = 2_000;
const MAX_COMMAND_BYTES = 1 << 20;
const MAX_RESULT_BYTES = 8 << 20;

// Separate admission budget. The script retains its full execution timeout.
// Match the desktop run maximum and default. MCP sends 120000 for both
// omitted and explicit maximum timeouts; direct commands may omit the field.
const MAX_RUN_QUEUE_MS = 120_000;

type CommandJob = {
	command: BrowserRuntimeCommand;
	controller: AbortController;
	target: Duplex;
	epoch: number;
	enqueued: number;
	/** Wall-clock arrival, before the job waited behind its session's earlier commands. */
	receivedAt: number;
	started?: number;
	settled?: number;
	queueLimit?: number;
	timer?: ReturnType<typeof setTimeout>;
	cancelled?: number;
};

export type BrowserRuntimeCommand = {
	type: "command";
	requestId: string;
	sessionId: string;
	action: string;
	args?: Record<string, unknown>;
};

type BrowserRuntimeCancel = {
	type: "cancel";
	requestId: string;
};

type BrowserRuntimePing = {
	type: "ping";
};

export type BrowserRuntimeExecuteContext = {
	/** When the command arrived, before it waited behind its session's earlier commands. */
	receivedAt?: number;
};

// The daemon's answer to the hello (backend/internal/browserruntime/broker.go).
type BrowserRuntimeHelloReply =
	| { type: "hello-ok" }
	| { type: "hello-rejected"; error?: BrowserRuntimeCommandError };

type Handshake = {
	accept: () => void;
	refuse: (error: BrowserRuntimeCommandError | undefined) => void;
};

const CONNECTING: BrowserRuntimeState = { connected: false, connecting: true, rejected: false };
const CONNECTED: BrowserRuntimeState = { connected: true, connecting: false, rejected: false };
const REJECTED: BrowserRuntimeState = { connected: false, connecting: false, rejected: true };
export const BROWSER_RUNTIME_DISCONNECTED: BrowserRuntimeState = { connected: false, connecting: false, rejected: false };

export type BrowserRuntimeCommandError = {
	code: string;
	message: string;
};

export interface BrowserRuntimeLinkHandle {
	readonly state: BrowserRuntimeState;
	/** Tears the link down without reporting a state; the caller publishes one. */
	dispose(): void;
	sendRows(rows: string[]): Promise<void>;
}

type BrowserRuntimeLinkOptions = {
	execute: (
		command: BrowserRuntimeCommand,
		signal: AbortSignal,
		context?: BrowserRuntimeExecuteContext,
	) => Promise<unknown>;
	token?: string;
	/** Whether this app can execute the `run` command. */
	run?: boolean;
	log?: (message: string) => void;
	onStateChange?: (state: BrowserRuntimeState) => void;
	/**
	 * Reported when the daemon refuses this app's hello, or drops the link before
	 * accepting it — which is how a daemon predating hello-rejected refuses a stale
	 * token. main.ts turns an unrecoverable reason into a replacement of the daemon
	 * it merely adopted; see browserRuntimeRecoveryDecision.
	 */
	onHandshakeRejected?: (reason: string) => void;
	dial?: () => Duplex;
	rows?: () => string[];
};

/**
 * The recovery decision's vocabulary, derived from the broker's stable error code
 * (backend/internal/browserruntime/broker.go). Only a rejected token is
 * unrecoverable by retrying; a protocol mismatch resolves once the app and the
 * daemon are upgraded together, so it keeps its own code.
 */
function handshakeRejectionReason(error: BrowserRuntimeCommandError | undefined): string {
	if (error?.code === "BROWSER_RUNTIME_TOKEN_REJECTED") return "invalid-token";
	return error?.code ?? "handshake-rejected";
}

export function connectBrowserRuntime(
	address: string | net.TcpNetConnectOpts,
	options: BrowserRuntimeLinkOptions,
): BrowserRuntimeLinkHandle {
	const log = options.log ?? (() => undefined);
	let disposed = false;
	let state = CONNECTING;
	let unansweredStreak = 0;
	let socket: Duplex | null = null;
	let retryTimer: ReturnType<typeof setTimeout> | null = null;
	let backoff = BACKOFF_INIT_MS;
	let buffer = "";
	let decoder = new StringDecoder("utf8");
	let connectionEpoch = 0;
	let helloVersion = PROTOCOL_VERSION;
	// The head keeps the lane until execute actually settles, even after
	// cancellation or reconnection. Waiting entries can be removed in O(1).
	const lanes = new Map<string, { jobs: Set<CommandJob>; closing: boolean }>();
	const activeCommands = new Map<string, CommandJob>();
	const setState = (next: BrowserRuntimeState) => {
		if (disposed || state === next) return;
		state = next;
		options.onStateChange?.(state);
	};

	const sendCancelledResultOnTarget = (command: BrowserRuntimeCommand, target: Duplex) => {
		if (target.destroyed) return;
		const frame = `${JSON.stringify({
			type: "result",
			requestId: command.requestId,
			ok: false,
			error: { code: "BROWSER_COMMAND_CANCELED", message: "Browser runtime link closed" },
		})}\n`;
		try {
			target.write(frame);
		} catch {
			// Socket already torn down; the daemon will observe disconnect.
		}
	};

	// Only the broker's opaque request ID and timing data. The engine's reported
	// wall time overlaps dispatchMs.
	const recordTiming = (job: CommandJob, outcome: string, result?: unknown) => {
		if (job.command.action !== "run") return;
		try {
			const now = job.settled ?? performance.now();
			const repl = result as { durationMs?: unknown; ok?: unknown } | undefined;
			log(`browser-runtime-link: run-timing ${JSON.stringify({
				requestId: job.command.requestId,
				outcome: outcome === "completed" && repl?.ok === false ? "script-error" : outcome,
				queueLimitMs: job.queueLimit,
				queueMs: Math.round((job.started ?? now) - job.enqueued),
				dispatchMs: job.started === undefined ? 0 : Math.round(now - job.started),
				replWallMs: typeof repl?.durationMs === "number" ? repl.durationMs : undefined,
				cancelToSettleMs: job.cancelled === undefined ? undefined : Math.round(now - job.cancelled),
			})}`);
		} catch {
			// Diagnostics must not block dispatch, cleanup or the next command.
		}
	};

	const cancelConnectionCommands = () => {
		for (const job of activeCommands.values()) {
			if (job.settled === undefined) sendCancelledResultOnTarget(job.command, job.target);
			clearTimeout(job.timer);
			if (job.started === undefined) {
				lanes.get(job.command.sessionId)?.jobs.delete(job);
				recordTiming(job, "disconnected-before-dispatch");
			} else if (job.settled === undefined) job.cancelled ??= performance.now();
			job.controller.abort();
		}
		activeCommands.clear();
	};

	const clearRetry = () => {
		if (retryTimer !== null) {
			clearTimeout(retryTimer);
			retryTimer = null;
		}
	};

	const destroySocket = () => {
		if (!socket) return;
		const target = socket;
		cancelConnectionCommands();
		connectionEpoch += 1;
		target.removeAllListeners();
		target.destroy();
		socket = null;
	};

	const send = async (message: unknown, target: Duplex, epoch: number): Promise<void> => {
		if (socket !== target || connectionEpoch !== epoch || target.destroyed) return;
		const frame = `${JSON.stringify(message)}\n`;
		if (Buffer.byteLength(frame, "utf8") > MAX_RESULT_BYTES) {
			throw Object.assign(new Error(`Browser result exceeds ${MAX_RESULT_BYTES} bytes`), {
				code: "BROWSER_RESULT_TOO_LARGE",
			});
		}
		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				target.off("error", onError);
				reject(error);
			};
			target.once("error", onError);
			target.write(frame, (error) => {
				target.off("error", onError);
				if (error) reject(error);
				else resolve();
			});
		});
	};

	const sendCancelledResult = async (
		command: BrowserRuntimeCommand,
		target: Duplex,
		epoch: number,
	) => {
		try {
			await send(
				{
					type: "result",
					requestId: command.requestId,
					ok: false,
					error: { code: "BROWSER_COMMAND_CANCELED", message: "Browser runtime link closed" },
				},
				target,
				epoch,
			);
		} catch {
			// Socket already torn down; the daemon will observe disconnect.
		}
	};

	const respond = async (job: CommandJob) => {
		const { command, target, epoch, controller } = job;
		let result: unknown;
		let outcome = "completed";
		try {
			controller.signal.throwIfAborted();
			result = await options.execute(command, controller.signal, { receivedAt: job.receivedAt });
			controller.signal.throwIfAborted();
			job.settled = performance.now();
			await send({ type: "result", requestId: command.requestId, ok: true, result }, target, epoch);
		} catch (error) {
			outcome = job.settled === undefined ? "dispatch-error" : "response-error";
			job.settled ??= performance.now();
			if (controller.signal.aborted) {
				outcome = "cancelled";
				if (activeCommands.get(command.requestId) === job) {
					await sendCancelledResult(command, target, epoch);
				}
				return;
			}
			const normalized = normalizeCommandError(error);
			try {
				await send({ type: "result", requestId: command.requestId, ok: false, error: normalized }, target, epoch);
			} catch (sendError) {
				log(`browser-runtime-link: response failed: ${String(sendError)}`);
				target.destroy();
			}
		} finally {
			if (activeCommands.get(command.requestId) === job) {
				activeCommands.delete(command.requestId);
			}
			recordTiming(job, outcome, result);
		}
	};

	const refuseQueued = (job: CommandJob, timedOut: boolean) => {
		const { command, target, epoch } = job;
		if (job.started !== undefined || activeCommands.get(command.requestId) !== job) return;
		clearTimeout(job.timer);
		lanes.get(command.sessionId)?.jobs.delete(job);
		activeCommands.delete(command.requestId);
		recordTiming(job, timedOut ? "queue-timeout" : "cancelled-before-dispatch");
		const error = timedOut
			? {
				code: "AGENT_BROWSER_TIMEOUT",
				message: `Browser run queue timeout after ${job.queueLimit} ms. This script did not start. Earlier work may still be active.`,
			}
			: { code: "BROWSER_COMMAND_CANCELED", message: "Browser command canceled before dispatch" };
		void send({ type: "result", requestId: command.requestId, ok: false, error }, target, epoch)
			.catch(() => target.destroy());
	};

	const cancelJob = (job: CommandJob) => {
		if (job.started === undefined) refuseQueued(job, false);
		else if (job.settled === undefined) {
			job.cancelled ??= performance.now();
			job.controller.abort();
		}
	};

	const drain = async (sessionId: string, lane: Set<CommandJob>) => {
		// Let a cancel later in the same socket chunk withdraw the command.
		await Promise.resolve();
		for (const job of lane) {
			const now = performance.now();
			if (job.queueLimit !== undefined && now - job.enqueued >= job.queueLimit) {
				refuseQueued(job, true);
				continue;
			}
			clearTimeout(job.timer);
			job.started = now;
			await respond(job);
			lane.delete(job);
		}
		lanes.delete(sessionId);
	};

	const enqueue = (command: BrowserRuntimeCommand, target: Duplex, epoch: number) => {
		const { sessionId, requestId } = command;
		if (activeCommands.has(requestId)) return;
		const existing = lanes.get(sessionId);
		const lane = existing ?? { jobs: new Set<CommandJob>(), closing: false };
		const job: CommandJob = {
			command, target, epoch, controller: new AbortController(), enqueued: performance.now(), receivedAt: Date.now(),
		};
		activeCommands.set(requestId, job);
		if (lane.closing) {
			refuseQueued(job, false);
			return;
		}
		if (command.action === "__destroy-session") {
			// Do not wait behind running work or execute stale writes.
			lane.closing = true;
			for (const prior of lane.jobs) cancelJob(prior);
		}
		if (command.action === "run" && lane.jobs.size) {
			const requested = command.args?.timeoutMs;
			job.queueLimit = typeof requested === "number" && Number.isFinite(requested) && requested >= 1
				? Math.min(Math.trunc(requested), MAX_RUN_QUEUE_MS) : MAX_RUN_QUEUE_MS;
			job.timer = setTimeout(() => refuseQueued(job, true), job.queueLimit);
		}
		lane.jobs.add(job);
		if (!existing) {
			lanes.set(sessionId, lane);
			void drain(sessionId, lane.jobs);
		}
	};

	const consumeLine = (line: string, target: Duplex, epoch: number, handshake: Handshake) => {
		if (!line.trim()) return;
		let message:
			| BrowserRuntimeCommand
			| BrowserRuntimeCancel
			| BrowserRuntimeHelloReply
			| BrowserRuntimePing;
		try {
			message = JSON.parse(line) as
				| BrowserRuntimeCommand
				| BrowserRuntimeCancel
				| BrowserRuntimeHelloReply
				| BrowserRuntimePing;
		} catch {
			return;
		}
		if (message.type === "hello-rejected") {
			handshake.refuse(message.error);
			return;
		}
		// An older daemon never sends hello-ok, but it writes commands (and pings)
		// only to a runtime it accepted, so any other frame accepts the link as well.
		handshake.accept();
		if (message.type === "hello-ok") return;
		if (message.type === "ping") {
			// Liveness is answered outside the per-session command chains so a
			// wedged operation can never starve the heartbeat.
			void send({ type: "pong" }, target, epoch).catch(() => {
				// Socket already torn down; the daemon will observe disconnect.
			});
			return;
		}
		if (message.type === "cancel" && typeof message.requestId === "string") {
			const job = activeCommands.get(message.requestId);
			if (job) cancelJob(job);
			return;
		}
		const command = message as BrowserRuntimeCommand;
		command.sessionId ??= "";
		if (
			command.type !== "command" ||
			typeof command.requestId !== "string" ||
			typeof command.sessionId !== "string" ||
			typeof command.action !== "string"
		) {
			return;
		}
		enqueue(command, target, epoch);
	};

	const consume = (chunk: Buffer, target: Duplex, epoch: number, handshake: Handshake) => {
		if (socket !== target || connectionEpoch !== epoch) return;
		buffer += decoder.write(chunk);
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) {
				if (Buffer.byteLength(buffer, "utf8") > MAX_COMMAND_BYTES) {
					log("browser-runtime-link: oversized command frame; reconnecting");
					target.destroy();
				}
				return;
			}
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (Buffer.byteLength(line, "utf8") > MAX_COMMAND_BYTES) {
				log("browser-runtime-link: oversized command frame; reconnecting");
				target.destroy();
				return;
			}
			consumeLine(line, target, epoch, handshake);
		}
	};

	const scheduleReconnect = () => {
		if (disposed) return;
		clearRetry();
		const delay = backoff;
		backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
		retryTimer = setTimeout(connect, delay);
	};

	function connect() {
		if (disposed) return;
		destroySocket();
		buffer = "";
		decoder = new StringDecoder("utf8");
		const epoch = ++connectionEpoch;
		const next: Duplex = options.dial ? options.dial() : typeof address === "string" ? net.connect(address) : net.connect(address);
		socket = next;
		let opened = false;
		let accepted = false;
		let refused = false;
		let downgraded = false;
		// A TCP connect is not an accepted link: only the daemon's answer to the
		// hello settles the handshake. Treating connect as success flipped the state
		// and reset the backoff on every refused attempt (#6466).
		const handshake: Handshake = {
			accept: () => {
				if (accepted || refused || socket !== next || connectionEpoch !== epoch) return;
				accepted = true;
				unansweredStreak = 0;
				backoff = BACKOFF_INIT_MS;
				setState(CONNECTED);
				log("browser-runtime-link: connected");
			},
			refuse: (error) => {
				if (accepted || refused || socket !== next || connectionEpoch !== epoch) return;
				if (error?.code === "BROWSER_RUNTIME_PROTOCOL_MISMATCH" && helloVersion === PROTOCOL_VERSION) {
					helloVersion = FALLBACK_PROTOCOL_VERSION;
					downgraded = true;
					log(`browser-runtime-link: ${error.message}; retrying as v${FALLBACK_PROTOCOL_VERSION}`);
					next.destroy();
					return;
				}
				refused = true;
				// Keep the daemon's reason: a stale token, a protocol mismatch and a
				// malformed hello are all refusals, with different causes.
				const reason = error ? `${error.code}: ${error.message}` : "no reason given";
				log(
					`browser-runtime-link: the Orchestrator daemon refused this app's browser runtime (${reason}); ` +
						"run `ao stop`, then reopen Orchestrator.",
				);
				setState({ ...REJECTED, rejectionCode: error?.code });
				// A refused token cannot be retried into acceptance, so the caller may
				// have to retire the daemon it adopted instead of waiting for a redial.
				options.onHandshakeRejected?.(handshakeRejectionReason(error));
			},
		};
		const hello = () => {
			if (disposed) {
				next.destroy();
				return;
			}
			opened = true;
			const rows = options.rows?.();
			void send({ type: "hello", version: helloVersion, token: options.token, run: options.run, ...(rows ? { rows } : {}) }, next, epoch).catch((error) => {
				log(`browser-runtime-link: hello failed: ${String(error)}`);
				next.destroy();
			});
		};
		if (options.dial) hello();
		else next.on("connect", hello);
		next.on("data", (chunk) => consume(chunk, next, epoch, handshake));
		next.on("error", (error) => log(`browser-runtime-link: error: ${error.message}`));
		let connectionTornDown = false;
		const tearDownConnection = () => {
			if (connectionTornDown || socket !== next || connectionEpoch !== epoch) return;
			connectionTornDown = true;
			cancelConnectionCommands();
			socket = null;
			connectionEpoch += 1;
			// The same token would be refused again. Stay down until the user asks to
			// reconnect or the daemon changes, both of which build a new link.
			if (refused) return;
			if (downgraded) {
				scheduleReconnect();
				return;
			}
			// The next dial may reach an upgraded daemon.
			helloVersion = PROTOCOL_VERSION;
			if (accepted) {
				// A daemon restart or replaced link. Redial at once, and report a
				// disconnect only if that attempt fails too.
				setState(CONNECTING);
			} else {
				// An unreachable daemon, a transport error, or an older daemon closing on
				// a hello it refused. None of these proves a refusal, so keep retrying
				// without resetting the backoff.
				unansweredStreak += 1;
				if (unansweredStreak === 1) log("browser-runtime-link: link closed before the daemon answered the hello; retrying");
				// A daemon predating hello-rejected refuses a stale token by simply
				// hanging up, so this is the only signal the recovery path gets for it.
				// An accepted link that drops is an ordinary disconnect, reported above
				// instead, and must never retire a healthy daemon.
				if (opened) options.onHandshakeRejected?.(HANDSHAKE_CLOSED_BEFORE_ACCEPT);
				setState(BROWSER_RUNTIME_DISCONNECTED);
			}
			if (!disposed) scheduleReconnect();
		};
		// Cancel while the socket may still accept writes; 'close' can arrive too late.
		next.on("end", tearDownConnection);
		next.on("close", tearDownConnection);
	}

	options.onStateChange?.(state);
	connect();
	return {
		get state() {
			return state;
		},
		dispose() {
			disposed = true;
			clearRetry();
			destroySocket();
		},
		async sendRows(rows: string[]) {
			if (!socket) return;
			await send({ type: "rows", rows }, socket, connectionEpoch).catch(() => undefined);
		},
	};
}

function normalizeCommandError(error: unknown): BrowserRuntimeCommandError {
	if (isCommandError(error)) {
		return { code: error.code, message: error.message };
	}
	return {
		code: "BROWSER_COMMAND_FAILED",
		message: error instanceof Error ? error.message : "Browser command failed",
	};
}

function isCommandError(error: unknown): error is BrowserRuntimeCommandError {
	return Boolean(
		error &&
		typeof error === "object" &&
		typeof (error as BrowserRuntimeCommandError).code === "string" &&
		typeof (error as BrowserRuntimeCommandError).message === "string",
	);
}

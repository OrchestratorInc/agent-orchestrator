import type { components } from "../../api/schema";
import { apiErrorCode, apiErrorMessage } from "./api-client";
import { apiErrorException } from "./api-error-exception";
import { aoBridge } from "./bridge";
import type { clientForSessionHost } from "./host-clients";
import { HOST_UNREACHABLE_CODES, LOCAL_HOST } from "./hosts";

type Client = ReturnType<typeof clientForSessionHost>;
type Transfer = components["schemas"]["SessionTransfer"];
type Destination = { hostId: string; label: string; projectId: string };

export type MoveStep = "prepare" | "copy" | "receive" | "commit";

export type MoveInput = {
	/** agent is the session's agent id, checked on the destination before the source agent stops. */
	source: { client: Client; hostId: string; sessionId: string; label: string; agent?: string };
	target: { client: Client; hostId: string; label: string; projectId: string };
	transferId?: string;
	/** End a turn in progress instead of refusing to move. */
	stopTurn?: boolean;
	/** Let the daemon that runs the move wait for a turn in progress. */
	afterTurn?: boolean;
	/** A move the source's daemon already runs, to follow instead of starting one. */
	follow?: DaemonMove;
	onStep?: (step: MoveStep) => void;
	/** Each reading of a move a daemon runs. */
	onDaemonMove?: (move: DaemonMove) => void;
};

export type MoveResult = {
	sessionId: string;
	warnings: string[];
	/** False when the old session could not be marked as moved; retry with commitMove. */
	committed: boolean;
	commitError?: string;
	transferId: string;
	/** The destination as the source records it. */
	destination: Destination;
	/** False when no conversation was copied or it could not be resumed, so the agent started from a summary. */
	resumed: boolean;
};

/** A move that failed before the destination took the session. */
export class MoveError extends Error {
	constructor(message: string, readonly step: MoveStep, readonly resumedSource: boolean, readonly code?: string, readonly transferId?: string) {
		super(message);
		this.name = "MoveError";
	}
}

export function newTransferId(): string {
	return "tr" + crypto.randomUUID().replaceAll("-", "").slice(0, 24);
}

/**
 * Moves a session from one AO daemon to another: prepare on the source, copy
 * its one file of work and conversation, receive on the destination, then mark the source
 * moved. Until the destination accepts the session, a failure cancels the move
 * and resumes the source agent, so nothing is lost. After that, only marking
 * the source is left, which commitMove can retry. Running it again after an
 * interrupted move to the same destination finishes that move: the destination
 * may have started it, so it is asked before anything is copied or cancelled.
 */
export async function moveSession(input: MoveInput): Promise<MoveResult> {
	const { source, target } = input;
	if (input.follow) return followDaemonMove(input, input.follow);
	if (daemonRuns(input)) {
		const moved = await moveFromDaemon(input);
		if (moved) return moved;
	}
	let transferId = input.transferId ?? newTransferId();
	let step: MoveStep = "prepare";
	let sessionId: string;
	let warnings: string[];
	let resumed: boolean;
	let transfer: Transfer | undefined;
	input.onStep?.("prepare");
	await checkDestination(target);
	const destination = await recordedDestination(target);
	const agentName = await checkDestinationAgent(target, source.agent);
	try {
		const prepared = await reach(source.label, source.client.POST("/api/v1/sessions/{sessionId}/transfer/prepare", {
			params: { path: { sessionId: source.sessionId } },
			// "This computer" means nothing on the destination; empty makes the source daemon use its hostname.
			body: {
				transferId,
				sourceLabel: source.hostId === LOCAL_HOST ? "" : source.label,
				destination: { ...destination, sessionId: "" },
				...(input.stopTurn ? { stopTurn: true } : {}),
			},
		}));
		if (prepared.error || !prepared.data) throw apiErrorException(prepared.error, "Could not prepare the move");
		transfer = prepared.data.transfer;
		// An unfinished earlier move to this destination comes back instead of a new one.
		const earlier = transfer.transferId !== transferId;
		transferId = transfer.transferId;
		step = "receive";
		let received = earlier ? await receiveUnlessNotCopied(target.client, target.projectId, transfer, target.label) : undefined;
		if (!received) {
			if (transfer.archive) {
				step = "copy";
				input.onStep?.("copy");
				await copyArchive(source, target, transferId);
			}
			step = "receive";
			input.onStep?.("receive");
			received = await receive(target.client, target.projectId, transfer, target.label);
		}
		({ sessionId, warnings, resumed } = received);
	} catch (error) {
		const code = error instanceof Error ? apiErrorCode(error.cause) : undefined;
		const message = code === "AGENT_AUTH_REQUIRED" ? notSignedIn(agentName ?? "The agent", target.label)
			// An AO that receives only workers finds an orchestrator's transfer incomplete.
			: code === "TRANSFER_INCOMPLETE" ? `${target.label} runs an AO version that cannot receive this session; update AO there first`
			: error instanceof Error ? error.message : String(error);
		if (step === "prepare" && code === "TRANSFER_AGENT_BUSY") throw new MoveError(message, step, true, code);
		if (step === "prepare" && (code === "SESSION_MOVING" || code === "SESSION_MOVED")) throw new MoveError(message, step, false, code);
		// The destination may have started the session before it stopped answering.
		// Leave the move pending so Retry finishes it instead of running it twice.
		if (step === "receive" && (error instanceof Unreachable || code === "TRANSFER_UNCONFIRMED")) throw new MoveError(message, step, false, "RECEIVE_UNCONFIRMED", transferId);
		// Another app moving this session may have delivered it while this copy failed.
		const delivered = step === "copy" && transfer
			? await receiveUnlessNotCopied(target.client, target.projectId, transfer, target.label).catch(async (recoveryError: unknown) => {
				const refusal = recoveryError instanceof Error ? apiErrorCode(recoveryError.cause) : undefined;
				const detail = recoveryError instanceof Error ? recoveryError.message : message;
				if (!refusal || refusal === "TRANSFER_UNCONFIRMED" || recoveryError instanceof Unreachable) {
					throw new MoveError(detail, "receive", false, "RECEIVE_UNCONFIRMED", transferId);
				}
				const outcome = await cancelMove(source, transferId, target);
				throw new MoveError(detail, "receive", outcome === "running", outcome === "pending" ? "RECEIVE_UNCONFIRMED" : refusal, transferId);
			})
			: undefined;
		if (!delivered) {
			const outcome = await cancelMove(source, transferId, target);
			throw new MoveError(message, step, outcome === "running", outcome === "pending" ? "RECEIVE_UNCONFIRMED" : code, transferId);
		}
		({ sessionId, warnings, resumed } = delivered);
	}
	input.onStep?.("commit");
	const commitError = await commitMove(source, destination, transferId, sessionId, resumed);
	return { sessionId, warnings, committed: !commitError, commitError, transferId, destination, resumed };
}

export type DaemonMove = components["schemas"]["HostMoveStatus"];

/** This computer's daemon runs a move from here to a saved host, so it finishes if the app quits. */
export const daemonRuns = ({ source, target }: MoveInput) => source.hostId === LOCAL_HOST && target.hostId !== LOCAL_HOST;

/** Runs the move in this computer's daemon and follows it; undefined when the daemon cannot run moves. */
async function moveFromDaemon(input: MoveInput): Promise<MoveResult | undefined> {
	const { source, target } = input;
	input.onStep?.("prepare");
	const started = await aoBridge.remotes.startMove(target.hostId, source.sessionId, {
		projectId: target.projectId,
		...(input.transferId ? { transferId: input.transferId } : {}),
		...(input.stopTurn ? { stopTurn: true } : {}),
		...(input.afterTurn ? { afterTurn: true } : {}),
	});
	if (!started.ok) {
		const code = apiErrorCode(started.body);
		if (started.status === 501 || (started.status === 404 && !code)) return undefined;
		throw new MoveError(apiErrorMessage(started.body, "Could not start the move"), "prepare", true, code);
	}
	return followDaemonMove(input, (started.body as { move: DaemonMove }).move);
}

/** How many reads in a row may go unanswered, about a minute, before the move counts as lost. */
const MISSED_READS = 60;

async function followDaemonMove(input: MoveInput, started: DaemonMove): Promise<MoveResult> {
	const { source, target } = input;
	let move = started;
	let step = move.step;
	input.onDaemonMove?.(move);
	for (let missed = 0; move.state === "moving" || move.state === "waiting"; ) {
		await new Promise((resolve) => setTimeout(resolve, 1000));
		const res = await source.client.GET("/api/v1/sessions/{sessionId}/move", { params: { path: { sessionId: source.sessionId } } }).catch(() => undefined);
		if (!res?.data) {
			const code = apiErrorCode(res?.error);
			if ((!code || HOST_UNREACHABLE_CODES.has(code)) && ++missed < MISSED_READS) continue;
			// The daemon restarted and forgot the move. Without a transfer on record it had changed nothing.
			if (move.state === "waiting" && await neverPrepared(source)) throw new MoveError("Orchestrator restarted before the turn ended", "prepare", await agentRunning(source), undefined, move.transferId);
			// It may have finished there, so finish or keep it from the banner.
			throw new MoveError(`${target.label} did not confirm the move`, "receive", false, "RECEIVE_UNCONFIRMED", move.transferId);
		}
		missed = 0;
		const next = res.data.move;
		if (next.destination.hostId !== started.destination.hostId || next.destination.projectId !== started.destination.projectId) {
			throw new MoveError("Another move replaced this one", "prepare", true, "MOVE_CANCELLED", move.transferId);
		}
		move = next;
		input.onDaemonMove?.(move);
		if (move.step && move.step !== step) input.onStep?.((step = move.step) as MoveStep);
	}
	if (move.state === "failed") throw new MoveError(move.error ?? "The move failed", (move.step || "prepare") as MoveStep, Boolean(move.sourceRunning), move.code, move.transferId);
	return {
		sessionId: move.destination.sessionId,
		warnings: move.warnings ?? [],
		committed: !move.commitError,
		commitError: move.commitError || undefined,
		transferId: move.transferId ?? "",
		destination: { hostId: move.destination.hostId, label: target.label, projectId: target.projectId },
		resumed: move.destination.resumed ?? false,
	};
}

async function neverPrepared(source: MoveInput["source"]): Promise<boolean> {
	const res = await source.client.GET("/api/v1/sessions/{sessionId}/transfer", { params: { path: { sessionId: source.sessionId } } }).catch(() => undefined);
	return Boolean(res?.data && !res.data.movedTo && !res.data.pending);
}

async function agentRunning(source: MoveInput["source"]): Promise<boolean> {
	const res = await source.client.GET("/api/v1/sessions/{sessionId}", { params: { path: { sessionId: source.sessionId } } }).catch(() => undefined);
	return Boolean(res?.data && !res.data.session.isTerminated && res.data.session.activity?.state !== "exited");
}

const notSignedIn = (agent: string, host: string) => `${agent} isn't signed in on ${host}. Sign in there, then move the session.`;

/**
 * Refuses before the source agent stops when the destination lacks the agent
 * or its sign-in. The check runs afresh there, so a stale cached refusal
 * clears too. Returns the agent's name.
 */
async function checkDestinationAgent(target: MoveInput["target"], agent: string | undefined): Promise<string | undefined> {
	if (!agent) return undefined;
	const res = await target.client.POST("/api/v1/agents/readiness/ensure", { body: { purpose: "launch", agentIds: [agent] } }).catch(() => undefined);
	const ready = res?.data?.agents?.find((snapshot) => snapshot.id === agent);
	if (!ready) throw new MoveError(`Could not check ${agent} on ${target.label}. Try again.`, "prepare", true);
	const name = ready.label || agent;
	if (ready?.installation?.state === "not_installed") throw new MoveError(`${name} is not installed on ${target.label}. Install it there, then move the session.`, "prepare", true, "AGENT_NOT_INSTALLED");
	if (ready?.authentication?.state === "unauthorized") throw new MoveError(notSignedIn(name, target.label), "prepare", true, "AGENT_AUTH_REQUIRED");
	return name;
}

/** Refuses a destination whose AO has no receive route, before the source agent stops. */
async function checkDestination(target: MoveInput["target"]): Promise<void> {
	const res = await target.client.POST("/api/v1/sessions/transfer/receive", { body: {} as never }).catch(() => undefined);
	if (apiErrorCode(res?.error) === "TRANSFER_INCOMPLETE") return;
	const message = res && !HOST_UNREACHABLE_CODES.has(apiErrorCode(res.error))
		? `${target.label} runs an AO version that cannot receive sessions; update AO there first`
		: `${target.label} is not reachable`;
	throw new MoveError(message, "prepare", true);
}

/**
 * The source keeps the destination's machine ID and name: "local" and "This
 * computer" would point at whichever computer opens the old session.
 */
async function recordedDestination(target: MoveInput["target"]): Promise<Destination> {
	if (target.hostId !== LOCAL_HOST) return { hostId: target.hostId, label: target.label, projectId: target.projectId };
	const [identity, name] = await Promise.all([
		target.client.GET("/api/v1/identity").catch(() => undefined),
		aoBridge.remotes.computerName().catch(() => ""),
	]);
	if (!identity?.data) throw new MoveError(`${target.label} is not reachable`, "prepare", true);
	return { hostId: identity.data.hostId, label: name || target.label, projectId: target.projectId };
}

export async function cancelMove(source: MoveInput["source"], transferId: string, target: MoveInput["target"]) {
	try {
		const blocked = await target.client.POST("/api/v1/sessions/transfer/{transferId}/cancel", { params: { path: { transferId } } });
		if (blocked.error) return "pending";
		const cancelled = await source.client.POST("/api/v1/sessions/{sessionId}/transfer/cancel", {
			params: { path: { sessionId: source.sessionId } }, body: { transferId },
		});
		if (cancelled.error) return "pending";
	} catch {
		return "pending";
	}
	return await resumeSource(source) ? "running" : "stopped";
}

export async function resumeSource(source: MoveInput["source"]): Promise<boolean> {
	return source.client.POST("/api/v1/sessions/{sessionId}/resume-agent", { params: { path: { sessionId: source.sessionId } } }).then(
		(res) => !res.error || apiErrorCode(res.error) === "AGENT_NOT_EXITED",
		() => false,
	);
}

class Unreachable extends Error {}

/**
 * The other computer did not answer: fetch rejects with a TypeError, and the app's
 * own proxy to a remote host answers with one of HOST_UNREACHABLE_CODES instead.
 */
async function reach<T extends { error?: unknown }>(label: string, call: Promise<T>): Promise<T> {
	const res = await call.catch((error: unknown): never => {
		throw error instanceof TypeError ? new Unreachable(`${label} is not reachable`) : error;
	});
	if (HOST_UNREACHABLE_CODES.has(apiErrorCode(res.error))) throw new Unreachable(`${label} is not reachable`);
	return res;
}

async function copyArchive(source: MoveInput["source"], target: MoveInput["target"], transferId: string): Promise<void> {
	const archive = await reach(source.label, source.client.GET("/api/v1/sessions/{sessionId}/transfer/{transferId}/archive", {
		params: { path: { sessionId: source.sessionId, transferId } },
		parseAs: "blob",
	}));
	if (archive.error || !archive.data) throw apiErrorException(archive.error, "Could not read the work to move");
	const res = await reach(target.label, target.client.PUT("/api/v1/sessions/transfer/{transferId}/archive", {
		params: { path: { transferId } },
		// A Blob reaches Electron's request hooks by reference; a byte array is copied into the main process.
		body: archive.data as never,
		bodySerializer: (body: unknown) => body as BodyInit,
		headers: { "Content-Type": "application/octet-stream" },
	}));
	if (res.error) throw apiErrorException(res.error, "Could not copy the work to the other computer");
}

/** Receive is idempotent per transfer, so a dropped response is retried once
 *  before the source is resumed; otherwise both computers could run it. */
async function receive(target: Client, projectId: string, transfer: Transfer, label: string): Promise<{ sessionId: string; warnings: string[]; resumed: boolean }> {
	for (let attempt = 0; ; attempt++) {
		try {
			const res = await reach(label, target.POST("/api/v1/sessions/transfer/receive", { body: { projectId, transfer } }));
			// An answer that is not the daemon's own, such as a tunnel's timeout page, says nothing about the session.
			if (!res.data && !apiErrorCode(res.error)) throw new Unreachable(`${label} is not reachable`);
			if (res.error || !res.data) throw apiErrorException(res.error, "The other computer could not start the session");
			const missed = (transfer.queuedMessages ?? []).slice(res.data.queuedMessages ?? 0);
			const undelivered = missed.length > 0 ? [`${label} runs an older version that does not take queued messages. Send these again: ${missed.map((message) => message.text).join(" | ")}`] : [];
			const forOthers = (transfer.otherAgentMessages ?? []).map(({ forAgent, text, unsure }) => unsure ? `A queued message may not have reached the agent after a move. Check the terminal, and send it again if it is missing: ${text}` : `Moving this session took a queued message for ${forAgent} off the queue without sending it. Send it to ${forAgent} again if you still need it: ${text}`);
			return { sessionId: res.data.session.id, warnings: [...(res.data.warnings ?? []), ...undelivered, ...forOthers], resumed: res.data.resumed ?? false };
		} catch (error) {
			if (attempt >= 1 || !(error instanceof Unreachable)) throw error;
		}
	}
}

/** Undefined when the destination has neither the session nor the copied file. */
async function receiveUnlessNotCopied(...args: Parameters<typeof receive>) {
	try {
		return await receive(...args);
	} catch (error) {
		if (error instanceof Error && apiErrorCode(error.cause) === "TRANSFER_ARCHIVE_INVALID") return undefined;
		throw error;
	}
}

/**
 * Marks the source session as moved. resumed says the destination resumed the
 * conversation, so the source deletes its copy. Returns the error message, or undefined.
 */
export async function commitMove(
	source: MoveInput["source"],
	destination: Destination,
	transferId: string,
	sessionId: string,
	resumed: boolean,
): Promise<string | undefined> {
	try {
		const res = await source.client.POST("/api/v1/sessions/{sessionId}/transfer/commit", {
			params: { path: { sessionId: source.sessionId } },
			body: { transferId, destination: { ...destination, sessionId, resumed } },
		});
		return res.error ? apiErrorMessage(res.error, "Could not mark the old session as moved") : undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

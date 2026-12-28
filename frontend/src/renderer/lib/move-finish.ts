import { useEffect } from "react";
import { create } from "zustand";
import { appI18n } from "../i18n";
import { useUiStore } from "../stores/ui-store";
import { apiErrorCode, apiErrorMessage } from "./api-client";
import { aoBridge } from "./bridge";
import { CloudCpError, type CloudCpClient } from "./cloud-cp";
import { PLAN_REFUSAL_CODES } from "./cloud-cp/client";
import { clientForSessionHost } from "./host-clients";
import type { CloudSessionRequest, MoveArtifacts, MovePushed } from "./move-session";
import { useCloudCp } from "../hooks/useCloudCp";

/**
 * The last step of a move, kept until it succeeds. Once the session runs at
 * its destination the move is not undone, so a failed last step is retried:
 * recording on this computer that a session moved to Orchestrator Cloud, or
 * deleting the Cloud session a session left for this computer. Both are safe
 * to repeat. addedAt and attempts bound the retries.
 */
export type UnfinishedMove = (
	| { kind: "complete"; host?: string; sessionId: string; moveId: string; orgId: string; cloudSessionId: string }
	| {
			kind: "delete-cloud";
			orgId: string;
			cloudSessionId: string;
			/** The move's export id: the delete holds only while the Cloud session was not used again since. */
			exportMoveId?: string;
	  }
) & {
	addedAt?: number;
	attempts?: number;
	/**
	 * The Orchestrator Cloud account that made the move. A Cloud step runs only
	 * under it: another account would be refused, or told the session does not
	 * exist, which must not read as deleted.
	 */
	accountId?: string;
};

/**
 * A move the person cancelled, kept until its session is back where it
 * started, so a closed app or a lost connection only delays that.
 */
export type CancelledMove = (
	| {
			/** To Orchestrator Cloud: the session goes on on its computer. */
			kind: "cancel";
			host?: string;
			hostLabel?: string;
			sessionId: string;
			/** The move stopped a running agent, which starts again. */
			agentWasRunning: boolean;
			/** The Cloud session the move made. */
			cloudSessionId?: string;
			/** The idempotency key it was created under; the move id when absent. */
			createKey?: string;
			/** The Cloud project the move made, which stays. */
			createdProject?: string;
	  }
	| {
			/** To this computer: the session goes on in Orchestrator Cloud. */
			kind: "cancel-here";
			cloudSessionId: string;
			/** Cloud was asked for the session, which stops its agent there. */
			exportAsked: boolean;
			/** The move Cloud cancels: another computer may move the session by then. */
			exportMoveId?: string;
			/** The project the move cloned, which stays. */
			cloned?: { project: string; path: string };
	  }
) & {
	moveId: string;
	orgId: string;
	title: string;
	branch?: string;
	pushed?: MovePushed;
	/** The export ended without saying whether it pushed. */
	mayBePushed?: boolean;
	/** The move stopped the agent in the middle of a turn. */
	agentWorked?: boolean;
	addedAt?: number;
	attempts?: number;
	accountId?: string;
};

const STORAGE_KEY = "ao.move.unfinished";
/** Apart from the others: an app from before Cancel would take one for a Cloud session to delete. */
const CANCELLED_KEY = "ao.move.cancelled";
const RETRY_MS = 30_000;
/** Retries stop after a day, or after this many tries, whichever comes first. */
export const MAX_FINISH_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_FINISH_ATTEMPTS = 200;

type MoveKey = { kind: "complete" | "cancel"; host?: string; sessionId: string } | { kind: "delete-cloud" | "cancel-here"; orgId: string; cloudSessionId: string };

function key(move: MoveKey): string {
	return "sessionId" in move
		? `${move.kind}:${move.host ?? ""}:${move.sessionId}`
		: `${move.kind}:${move.orgId}:${move.cloudSessionId}`;
}

function load<T>(storageKey: string, fallback: T): T {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "null");
		return saved && typeof saved === typeof fallback && Array.isArray(saved) === Array.isArray(fallback) ? (saved as T) : fallback;
	} catch {
		return fallback;
	}
}

function save(storageKey: string, value: unknown) {
	try {
		window.localStorage.setItem(storageKey, JSON.stringify(value));
		aoBridge.app.flushStorage();
	} catch {}
}

function isCancelled(move: UnfinishedMove | CancelledMove): move is CancelledMove {
	return move.kind === "cancel" || move.kind === "cancel-here";
}

function saveMoves(moves: (UnfinishedMove | CancelledMove)[]) {
	save(STORAGE_KEY, moves.filter((move) => !isCancelled(move)));
	save(CANCELLED_KEY, moves.filter(isCancelled));
}

type UnfinishedMoveStore = {
	moves: (UnfinishedMove | CancelledMove)[];
	add: (move: UnfinishedMove | CancelledMove) => void;
	remove: (move: UnfinishedMove | CancelledMove) => void;
	/** Counts a failed try of a move still in the queue. */
	tried: (move: UnfinishedMove | CancelledMove) => void;
};

export const useUnfinishedMoveStore = create<UnfinishedMoveStore>((set, get) => ({
	moves: [...load<UnfinishedMove[]>(STORAGE_KEY, []), ...load<CancelledMove[]>(CANCELLED_KEY, [])],
	add: (move) => {
		const moves = [...get().moves.filter((m) => key(m) !== key(move)), { ...move, addedAt: move.addedAt ?? Date.now(), attempts: move.attempts ?? 0 }];
		saveMoves(moves);
		set({ moves });
	},
	remove: (move) => {
		const moves = get().moves.filter((m) => key(m) !== key(move));
		saveMoves(moves);
		set({ moves });
		tellBusy(move);
	},
	tried: (move) => {
		const moves = get().moves.map((m) => (key(m) === key(move) ? { ...m, attempts: (m.attempts ?? 0) + 1 } : m));
		saveMoves(moves);
		set({ moves });
	},
}));

/**
 * One try of a move's last step: "done" when it is done or no longer needed,
 * "retry" when it may work later, busy when it also waits for the person, or a
 * permanent failure (a refusal such as 403, 409 or 422) with its reason.
 */
export type FinishOutcome = "done" | "retry" | "other-account" | "kept" | { busy: string } | { failed: string };

/** Refusals that retrying will not change. */
const PERMANENT_STATUSES = new Set([400, 401, 403, 409, 422]);
/** Refusals with a permanent status that say a retry is safe and may work. */
const RETRYABLE_CODES = new Set(["MOVE_TRANSCRIPT_NOT_CAPTURED"]);

function permanent(status: number | undefined, code: string | undefined): boolean {
	return status !== undefined && PERMANENT_STATUSES.has(status) && !RETRYABLE_CODES.has(code ?? "");
}

/** Tries the move's last step once. */
export async function finishMove(
	move: UnfinishedMove,
	deps: {
		daemon: (host?: string) => Pick<ReturnType<typeof clientForSessionHost>, "POST">;
		cloud: Pick<CloudCpClient, "deleteSession"> | null;
		/** The signed-in Orchestrator Cloud account, "" when signed out. */
		accountId?: string;
	},
): Promise<FinishOutcome> {
	if (move.kind === "complete") {
		const { error, response } = await deps.daemon(move.host).POST("/api/v1/sessions/{sessionId}/move/complete", {
			params: { path: { sessionId: move.sessionId } },
			body: { moveId: move.moveId, orgId: move.orgId, sessionId: move.cloudSessionId },
		});
		if (!error) return "done";
		// A session that is gone, or moved under another move, has nothing left to record.
		if (["SESSION_NOT_FOUND", "SESSION_MOVED"].includes(apiErrorCode(error) ?? "")) return "done";
		const reason = apiErrorMessage(error, "Could not mark the session as moved");
		if (apiErrorCode(error) === "MOVE_FOLDER_BUSY") return { busy: reason };
		const status = (response as { status?: number } | undefined)?.status;
		return permanent(status, apiErrorCode(error)) ? { failed: reason } : "retry";
	}
	if (move.accountId && move.accountId !== deps.accountId) return "other-account";
	if (!deps.cloud) return "retry";
	try {
		await (move.exportMoveId
			? deps.cloud.deleteSession(move.orgId, move.cloudSessionId, { moveId: move.exportMoveId })
			: deps.cloud.deleteSession(move.orgId, move.cloudSessionId));
		return "done";
	} catch (error) {
		if (error instanceof CloudCpError && error.status === 404) return "done";
		// Restarted or used after the move: it is the user's again, not a leftover copy.
		if (error instanceof CloudCpError && error.code === "MOVE_COPY_IN_USE") return "kept";
		if (error instanceof CloudCpError && permanent(error.status, error.code)) return { failed: error.message };
		return "retry";
	}
}

/** How a cancelled move stands: its session is back, is still to be put back, or runs in its new place; "in-use" when someone worked in the Cloud session it made. */
export type CancelOutcome = { agentStopped: boolean; mayBePushed?: boolean } | "in-use" | "retry" | "other-account" | "too-late" | { failed: string };

type CancelDeps = {
	daemon: (host?: string) => Pick<ReturnType<typeof clientForSessionHost>, "POST">;
	cloud: Pick<CloudCpClient, "createSession" | "deleteSession" | "cancelSessionMove" | "getSession"> | null;
	/** The signed-in Orchestrator Cloud account, "" when signed out. */
	accountId: string;
};

/** The daemon waits up to 15 s for a cancelled step to end. */
const CANCEL_CALL_MS = 20_000;
/** Cloud waits up to 45 s for the agent it starts again. */
const AGENT_START_MS = 60_000;

/** The answers of resume-agent that leave nothing to start. */
const AGENT_SETTLED = new Set(["AGENT_NOT_EXITED", "SESSION_TERMINATED", "SESSION_MOVED", "SESSION_NOT_FOUND"]);
/** The ones that ask to wait; another move that holds the session can still fail, and starts no agent then. */
const AGENT_BUSY = new Set(["AGENT_EXIT_IN_PROGRESS", "AGENT_RESUME_IN_PROGRESS", "SESSION_MOVING", "SESSION_OPERATION_IN_PROGRESS", "INTERFACE_TRANSITION_IN_PROGRESS"]);

/** Refusals Cloud gives a create only after it looked for a session under its key: none was made. */
const NOTHING_CREATED = new Set(["branch_in_use", "SANDBOX_QUOTA_EXCEEDED", "artifact_import_incomplete", ...PLAN_REFUSAL_CODES]);

/** The moves cancelled since the app started. */
const cancelledMoves = new Set<string>();

/** Whether the move is cancelled, which a session list read before that does not know: its id is refused from then on. */
export function wasCancelled(moveId: string | undefined): boolean {
	return moveId !== undefined && (cancelledMoves.has(moveId) || useUnfinishedMoveStore.getState().moves.some((move) => isCancelled(move) && move.moveId === moveId));
}

/** Whether a move was cancelled and its session is back: a late answer of it must not touch what a newer move saved. */
export function cancelSettled(moveId: string): boolean {
	return cancelledMoves.has(moveId) && !useUnfinishedMoveStore.getState().moves.some((move) => isCancelled(move) && move.moveId === moveId);
}

/** Asks the computer the move runs on to cancel it, which alone decides whether it still can be. */
export async function askCancel(move: CancelledMove, daemon: CancelDeps["daemon"]): Promise<"cancelled" | "retry" | "too-late" | { failed: string }> {
	const request = { body: { moveId: move.moveId }, signal: AbortSignal.timeout(CANCEL_CALL_MS) };
	const { error, response } = await (move.kind === "cancel"
		? daemon(move.host).POST("/api/v1/sessions/{sessionId}/move/cancel", { params: { path: { sessionId: move.sessionId } }, ...request })
		: daemon().POST("/api/v1/sessions/move/cancel", request));
	if (!error && response?.ok !== false) {
		cancelledMoves.add(move.moveId);
		return "cancelled";
	}
	const code = apiErrorCode(error);
	if (code === "MOVE_TOO_LATE" || code === "SESSION_NOT_FOUND") return "too-late";
	const status = response?.status;
	return permanent(status, code) || status === 404 || status === 501 ? { failed: apiErrorMessage(error, "Could not cancel the move") } : "retry";
}

/** The tries running now, so that a dialog and the loop never put one session back twice at once. */
const puttingBack = new Map<string, Promise<CancelOutcome>>();

/** Cancels a move and puts its session back, as far as that goes now. Safe to repeat. */
export function finishCancel(move: CancelledMove, deps: CancelDeps): Promise<CancelOutcome> {
	const running =
		puttingBack.get(move.moveId) ??
		putBack(move, deps)
			.catch((): CancelOutcome => "retry")
			.finally(() => puttingBack.delete(move.moveId));
	puttingBack.set(move.moveId, running);
	return running;
}

async function putBack(move: CancelledMove, deps: CancelDeps): Promise<CancelOutcome> {
	const asked = await askCancel(move, deps.daemon);
	if (asked !== "cancelled") return asked;
	return move.kind === "cancel" ? putBackHere(move, deps) : putBackInCloud(move, deps);
}

/** The agent here starts only once the move's Cloud session is gone: both would work on the branch. */
async function putBackHere(move: CancelledMove & { kind: "cancel" }, { daemon, cloud, accountId }: CancelDeps): Promise<CancelOutcome> {
	const saved = useUnsettledMoveStore.getState().moves[unsettledMoveKey(move.host, move.sessionId)];
	const unsettled = saved?.moveId === move.moveId ? saved : undefined;
	if (move.cloudSessionId || unsettled) {
		if (move.accountId && move.accountId !== accountId) return "other-account";
		if (!cloud) return "retry";
		try {
			const made = move.cloudSessionId ?? (unsettled && (await sessionMade(cloud, unsettled)));
			// Named by its create, Cloud deletes the session only while nobody used it.
			const moveId = move.createKey ?? unsettled?.key ?? move.moveId;
			if (made) await cloud.deleteSession(move.orgId, made, { moveId, signal: AbortSignal.timeout(CANCEL_CALL_MS) }).catch(unlessGone);
		} catch (error) {
			if (error instanceof CloudCpError && error.code === "MOVE_COPY_IN_USE") return "in-use";
			return cloudRefusal(error);
		}
	}
	if (!move.agentWasRunning) return { agentStopped: false };
	const { error, response } = await daemon(move.host).POST("/api/v1/sessions/{sessionId}/resume-agent", {
		params: { path: { sessionId: move.sessionId }, query: { cancelledMoveId: move.moveId } },
		signal: AbortSignal.timeout(AGENT_START_MS),
	});
	const code = apiErrorCode(error) ?? "";
	if (AGENT_BUSY.has(code)) return "retry";
	return { agentStopped: (Boolean(error) || response?.ok === false) && !AGENT_SETTLED.has(code) };
}

/** The session a create without an answer made: Cloud answers its key with the same session. */
async function sessionMade(cloud: NonNullable<CancelDeps["cloud"]>, { orgId, request, key, moveId }: UnsettledMove): Promise<string | undefined> {
	try {
		return (await cloud.createSession(orgId, request, { idempotencyKey: key ?? moveId, signal: AbortSignal.timeout(CANCEL_CALL_MS) })).session.id;
	} catch (error) {
		if (error instanceof CloudCpError && NOTHING_CREATED.has(error.code ?? "")) return undefined;
		throw error;
	}
}

async function putBackInCloud(move: CancelledMove & { kind: "cancel-here" }, { cloud, accountId }: CancelDeps): Promise<CancelOutcome> {
	if (!move.exportAsked || !move.exportMoveId) return { agentStopped: false };
	if (move.accountId && move.accountId !== accountId) return "other-account";
	if (!cloud) return "retry";
	try {
		const { agentStopped, branchMayBePushed } = await cloud.cancelSessionMove(move.orgId, move.cloudSessionId, move.exportMoveId, {
			signal: AbortSignal.timeout(AGENT_START_MS),
		});
		return { agentStopped, mayBePushed: branchMayBePushed };
	} catch (error) {
		if (!(error instanceof CloudCpError)) return "retry";
		if (error.code === "MOVE_TOO_LATE") return "too-late";
		// Deleted in Cloud meanwhile: nothing is left to put back.
		if (error.code === "SESSION_TERMINATED") return { agentStopped: false };
		if (error.status !== 404) return cloudRefusal(error);
		// A Cloud without the route answers 404 as well.
		const live = await liveInCloud(cloud, move.orgId, move.cloudSessionId);
		return live ? { failed: appI18n.t("moveHere.cancelUnsupported") } : { agentStopped: false };
	}
}

async function liveInCloud(cloud: NonNullable<CancelDeps["cloud"]>, orgId: string, sessionId: string): Promise<boolean> {
	try {
		return !(await cloud.getSession(orgId, sessionId, { signal: AbortSignal.timeout(CANCEL_CALL_MS) })).session.isTerminated;
	} catch (error) {
		unlessGone(error);
		return false;
	}
}

function unlessGone(error: unknown) {
	if (!(error instanceof CloudCpError && error.status === 404)) throw error;
}

/** Signing in again can change a 401. */
function cloudRefusal(error: unknown): CancelOutcome {
	return error instanceof CloudCpError && error.status !== 401 && (permanent(error.status, error.code) || error.status === 404) ? { failed: error.message } : "retry";
}

/** The cancels a dialog works on, which the loop leaves to it. */
const inDialog = new Set<string>();

/** Runs a dialog's work on a cancelled move, with the loop kept off it. */
export async function holdCancel<T>(move: CancelledMove, work: () => Promise<T>): Promise<T> {
	inDialog.add(key(move));
	try {
		return await work();
	} finally {
		inDialog.delete(key(move));
	}
}

/** Drops a cancel that needs nothing more, and what the move had saved for a Try again unless it was not cancelled. */
export function dropCancel(move: CancelledMove) {
	useUnfinishedMoveStore.getState().remove(move);
	if (!cancelledMoves.has(move.moveId)) return;
	const attempts: UnsettledMoveStore | UnsettledMoveHereStore = move.kind === "cancel" ? useUnsettledMoveStore.getState() : useUnsettledMoveHereStore.getState();
	const attemptKey = move.kind === "cancel" ? unsettledMoveKey(move.host, move.sessionId) : unsettledMoveHereKey(move.orgId, move.cloudSessionId);
	if (attempts.moves[attemptKey]?.moveId === move.moveId) attempts.set(attemptKey, undefined);
}

/** Where a move's work is on GitHub, for the person. */
export function pushedText({ branch, tip, wip, several }: MovePushed): string {
	if (!wip) return appI18n.t("move.failedPushed", { branch });
	return several ? appI18n.t("move.failedPushedWipSeveral", { branch }) : appI18n.t("move.failedPushedWip", { commit: tip.slice(0, 7), branch });
}

/** What became of a cancelled move, for the person. keep: there is more to know than that it worked. */
export function cancelText(move: CancelledMove, outcome: CancelOutcome): { title: string; body?: string; keep: boolean } {
	const { t } = appI18n;
	const { title, branch } = move;
	const here = move.kind === "cancel-here";
	if (outcome === "too-late") return { title: t(here ? "moveHere.cancelTooLate" : "move.cancelTooLate"), keep: false };
	if (outcome === "retry" || outcome === "other-account") return { title: t("move.cancelling"), body: t("move.cancelPending", { title }), keep: true };
	if (outcome === "in-use") return { title: t("move.cancelled"), body: t("move.cancelInUse", { title }), keep: true };
	if ("failed" in outcome) return { title: t("move.cancelGaveUp", { title }), body: outcome.failed || undefined, keep: true };
	const stays = here
		? t("moveHere.cancelledStays", { title })
		: move.hostLabel
			? t("move.cancelledStaysHost", { title, host: move.hostLabel })
			: t("move.cancelledStays", { title });
	const lines = [
		outcome.agentStopped ? t(here ? "moveHere.failedNotRestarted" : "move.failedNotRolledBack") : stays,
		move.agentWorked && t("move.cancelledTurn"),
		move.pushed ? pushedText(move.pushed) : branch && (move.mayBePushed || outcome.mayBePushed) && t("move.cancelledMayBePushed", { branch }),
		here ? move.cloned && t("moveHere.cancelledClone", move.cloned) : move.createdProject && t("move.cancelledProject", { project: move.createdProject }),
	].filter(Boolean);
	return { title: t("move.cancelled"), body: lines.join(" "), keep: outcome.agentStopped || lines.length > 1 };
}

/** Says what became of a cancelled move; the latest word replaces the one before. */
export function reportCancel(move: CancelledMove, outcome: CancelOutcome) {
	const { title, body, keep } = cancelText(move, outcome);
	useUiStore.getState().showGlobalToast(title, body, {
		tone: typeof outcome === "object" ? ("failed" in outcome ? "error" : "success") : "info",
		dedupeKey: `move-${key(move)}`,
		...(keep ? { durationMs: 0, dismissible: true } : {}),
	});
}

/** Takes back what was said of a cancelled move, once its session moves again. */
export function withdrawCancelReport(move: MoveKey) {
	const { globalToasts, dismissGlobalToast } = useUiStore.getState();
	for (const { dedupeKey, nonce } of globalToasts) if (dedupeKey === `move-${key(move)}`) dismissGlobalToast(nonce);
}

/** Whether a move has been retried long enough to stop. */
export function finishExpired(move: UnfinishedMove | CancelledMove, now = Date.now()): boolean {
	return (move.attempts ?? 0) >= MAX_FINISH_ATTEMPTS || now - (move.addedAt ?? now) >= MAX_FINISH_AGE_MS;
}

/** Says once that Orchestrator stopped finishing a move, and what to do instead. */
function reportGaveUp(move: UnfinishedMove, reason?: string) {
	const title = move.kind === "complete" ? appI18n.t("move.finishGaveUp") : appI18n.t("moveHere.finishGaveUp");
	useUiStore.getState().showGlobalToast(title, reason, { tone: "error" });
}

/**
 * Retries unfinished moves at start and every 30 s until each is done, a day
 * has passed, or the step is refused for good; the last two are said once.
 */
export function useFinishUnfinishedMoves() {
	const { client, userId } = useCloudCp();
	// Keyed on whether there is anything to finish, not on how much: a loop
	// that removes a finished move must not start another loop beside it.
	const hasMoves = useUnfinishedMoveStore((state) => state.moves.length > 0);
	useEffect(() => {
		if (!hasMoves) return;
		const run = async () => {
			// One loop at a time across effect re-runs (a new account, a new
			// client): an overlap would repeat move/complete and deleteSession,
			// count each try twice, and say a give-up twice.
			if (finishLoopRunning) return;
			finishLoopRunning = true;
			try {
				const store = useUnfinishedMoveStore.getState;
				const deps = { daemon: clientForSessionHost, cloud: client, accountId: client ? userId : "" };
				for (const move of store().moves) {
					if (isCancelled(move)) {
						await finishCancelLater(move, deps);
						continue;
					}
					const outcome = await finishMove(move, deps).catch((): FinishOutcome => "retry");
					if (outcome === "other-account") {
						// Waits for its account without counting tries, but not past a day.
						if (finishExpired({ ...move, attempts: 0 })) {
							store().remove(move);
							reportGaveUp(move);
						} else if (!toldOtherAccount.has(key(move))) {
							toldOtherAccount.add(key(move));
							useUiStore.getState().showGlobalToast(appI18n.t("moveHere.finishOtherAccount"), undefined, { tone: "info" });
						}
					} else if (outcome === "kept") {
						store().remove(move);
						useUiStore.getState().showGlobalToast(appI18n.t("moveHere.finishKeptInUse"), undefined, { tone: "info" });
					} else if (outcome === "done") {
						store().remove(move);
					} else if (outcome !== "retry" && "failed" in outcome) {
						store().remove(move);
						reportGaveUp(move, outcome.failed);
					} else if (finishExpired({ ...move, attempts: outcome === "retry" ? (move.attempts ?? 0) + 1 : 0 })) {
						store().remove(move);
						reportGaveUp(move, outcome === "retry" ? undefined : outcome.busy);
					} else {
						// Waits for the person to free the folder without counting tries.
						if (outcome === "retry") store().tried(move);
						tellBusy(move, outcome === "retry" ? undefined : outcome.busy);
					}
				}
			} finally {
				finishLoopRunning = false;
			}
		};
		void run();
		const timer = window.setInterval(() => void run(), RETRY_MS);
		return () => window.clearInterval(timer);
	}, [client, hasMoves, userId]);
}

/** One try of the loop at a cancelled move. */
async function finishCancelLater(move: CancelledMove, deps: CancelDeps) {
	const { moves, tried } = useUnfinishedMoveStore.getState();
	if (inDialog.has(key(move)) || !moves.some((queued) => key(queued) === key(move))) return;
	const outcome = await finishCancel(move, deps);
	if (outcome === "other-account" && !finishExpired({ ...move, attempts: 0 })) {
		if (toldOtherAccount.has(key(move))) return;
		toldOtherAccount.add(key(move));
		useUiStore.getState().showGlobalToast(appI18n.t("move.cancelOtherAccount"), undefined, { tone: "info" });
	} else if (outcome === "retry" && !finishExpired({ ...move, attempts: (move.attempts ?? 0) + 1 })) {
		tried(move);
	} else {
		dropCancel(move);
		reportCancel(move, outcome === "retry" || outcome === "other-account" ? { failed: "" } : outcome);
	}
}

/** A finishing loop is running (useFinishUnfinishedMoves): at most one at a time. */
let finishLoopRunning = false;

/** The moves already said to wait for another account, so that is said once each. */
const toldOtherAccount = new Set<string>();

/** What each move was last said to wait for, so that is said once each. */
const toldBusy = new Map<string, string>();

/** Says what the person has to end before the move can finish, in place of what was said before; without a reason nothing is left to end. */
function tellBusy(move: UnfinishedMove | CancelledMove, reason?: string) {
	if (toldBusy.get(key(move)) === reason) return;
	const { globalToasts, dismissGlobalToast, showGlobalToast } = useUiStore.getState();
	const dedupeKey = `move-busy:${key(move)}`;
	if (reason) {
		toldBusy.set(key(move), reason);
		showGlobalToast(appI18n.t("move.completeFailed"), reason, { tone: "info", durationMs: 0, dismissible: true, dedupeKey });
	} else {
		toldBusy.delete(key(move));
		for (const toast of globalToasts) if (toast.dedupeKey === dedupeKey) dismissGlobalToast(toast.nonce);
	}
}

/** Resets the loop's module state; tests only. */
export function resetFinishLoopForTests() {
	finishLoopRunning = false;
	toldOtherAccount.clear();
	toldBusy.clear();
	cancelledMoves.clear();
}

/**
 * A move to Orchestrator Cloud whose create got no clear answer, kept past
 * the dialog so Try again reuses its id, and so its idempotency key and
 * request: Cloud then returns the session it may have made instead of
 * starting a second one.
 */
export interface UnsettledMove {
	moveId: string;
	orgId: string;
	request: CloudSessionRequest;
	/** The createSession idempotency key; the move id when absent. */
	key?: string;
	pushed?: MovePushed;
	/** The artifact files that stay on this computer. */
	artifacts?: MoveArtifacts;
	agentWasRunning?: boolean;
	/** A Cloud project this move created. */
	projectId?: string;
	/** The Orchestrator Cloud account that made the move. */
	accountId?: string;
}

const UNSETTLED_KEY = "ao.move.unsettled";

/** The key a session's unsettled move is kept under. */
export function unsettledMoveKey(host: string | undefined, sessionId: string): string {
	return `${host ?? ""}:${sessionId}`;
}

type UnsettledMoveStore = {
	moves: Record<string, UnsettledMove>;
	set: (key: string, move: UnsettledMove | undefined) => void;
};

export const useUnsettledMoveStore = create<UnsettledMoveStore>((set, get) => ({
	moves: load<Record<string, UnsettledMove>>(UNSETTLED_KEY, {}),
	set: (key, move) => {
		const moves = { ...get().moves };
		if (move) moves[key] = move;
		else delete moves[key];
		save(UNSETTLED_KEY, moves);
		set({ moves });
	},
}));

/**
 * A move to this computer whose import may have started a session here, kept
 * past the dialog so a relaunch finishes it under the same move id: this
 * computer then returns that session instead of starting a second one.
 */
export interface UnsettledMoveHere {
	moveId: string;
	/** The project the import ran in; set once it may have started a session here. */
	projectId?: string;
	/** An export Orchestrator Cloud is still running for this move (a 202), which Try again waits on. */
	exportMoveId?: string;
	/** The id Cloud was last asked to export under, which it may hold the session for. */
	newExportId?: string;
	/** An import of this move got no clear answer: Cloud's agent stays stopped until it is reconciled. */
	importUnsettled?: boolean;
}

const UNSETTLED_HERE_KEY = "ao.move.here";

/** The key a Cloud session's unsettled move here is kept under. */
export function unsettledMoveHereKey(orgId: string, cloudSessionId: string): string {
	return `${orgId}:${cloudSessionId}`;
}

type UnsettledMoveHereStore = {
	moves: Record<string, UnsettledMoveHere>;
	set: (key: string, move: UnsettledMoveHere | undefined) => void;
};

export const useUnsettledMoveHereStore = create<UnsettledMoveHereStore>((set, get) => ({
	moves: load<Record<string, UnsettledMoveHere>>(UNSETTLED_HERE_KEY, {}),
	set: (key, move) => {
		const moves = { ...get().moves };
		if (move) moves[key] = move;
		else delete moves[key];
		save(UNSETTLED_HERE_KEY, moves);
		set({ moves });
	},
}));

/**
 * Where a Cloud session that moved to this computer continues here: the
 * session its move started. The Cloud copy then reads as moved away, and its
 * card links here. Kept on this computer only, newest last, at most
 * MAX_MOVED_HERE entries.
 */
export interface MovedHere {
	projectId: string;
	sessionId: string;
	at: number;
}

const MOVED_HERE_KEY = "ao.move.here.done";
const MAX_MOVED_HERE = 200;

type MovedHereStore = {
	moves: Record<string, MovedHere>;
	record: (orgId: string, cloudSessionId: string, here: Omit<MovedHere, "at">) => void;
};

export const useMovedHereStore = create<MovedHereStore>((set, get) => ({
	moves: load<Record<string, MovedHere>>(MOVED_HERE_KEY, {}),
	record: (orgId, cloudSessionId, here) => {
		const moves = { ...get().moves, [unsettledMoveHereKey(orgId, cloudSessionId)]: { ...here, at: Date.now() } };
		const keys = Object.keys(moves).sort((a, b) => moves[a].at - moves[b].at);
		for (const old of keys.slice(0, Math.max(0, keys.length - MAX_MOVED_HERE))) delete moves[old];
		save(MOVED_HERE_KEY, moves);
		set({ moves });
	},
}));

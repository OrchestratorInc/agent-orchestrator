import { create } from "zustand";
import { apiErrorCode } from "./api-client";
import { LOCAL_HOST } from "./hosts";
import { daemonRuns, MoveError, moveSession, type MoveInput, type MoveResult, type MoveStep } from "./host-move";

/**
 * asking: picked while Claude was mid-turn, waiting for the user to choose.
 * waiting: queued until the current turn ends. failed: stopped before the destination took it.
 */
export type MovePhase = "asking" | "waiting" | "moving" | "failed" | "done";

export type MoveTarget = { hostId: string; projectId: string; label: string };

export type MoveState = {
	phase: MovePhase;
	targetHostId: string;
	targetProjectId: string;
	targetLabel: string;
	/** The session's title, for the toast shown while its view is closed. */
	title?: string;
	step?: MoveStep;
	error?: MoveError;
	result?: MoveResult;
	/** Tells this run from a later one under the same key. */
	run?: object;
	transferId?: string;
	/** Asks the daemon that runs the move to stop waiting; true once it has. */
	cancel?: () => Promise<boolean>;
};

/**
 * Moves in progress, keyed by moveKey, and how many session views show each.
 * A move outlives the menu that started it; a move no view shows gets a toast.
 */
export const useMoveStore = create<{ moves: Record<string, MoveState>; shown: Record<string, number> }>(() => ({ moves: {}, shown: {} }));

export const moveKey = (hostId: string | undefined, sessionId: string) => `${hostId ?? LOCAL_HOST}:${sessionId}`;

/** Records that a session view shows this move; call the result when it stops. */
export function showMove(key: string): () => void {
	const add = (by: number) => useMoveStore.setState((state) => ({ shown: { ...state.shown, [key]: (state.shown[key] ?? 0) + by } }));
	add(1);
	return () => add(-1);
}

export const moveShown = (key: string) => (useMoveStore.getState().shown[key] ?? 0) > 0;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function update(key: string, next: Partial<MoveState>) {
	useMoveStore.setState((state) => ({ moves: { ...state.moves, [key]: { ...state.moves[key], ...next } as MoveState } }));
}

export function clearMove(key: string) {
	useMoveStore.setState((state) => {
		const { [key]: _, ...rest } = state.moves;
		return { moves: rest };
	});
}

/** Holds a move picked mid-turn until the user says when it should run. */
export function askMove(key: string, target: MoveTarget, title?: string) {
	const phase = useMoveStore.getState().moves[key]?.phase;
	if (phase === "waiting" || phase === "moving") return;
	useMoveStore.setState((state) => ({
		moves: { ...state.moves, [key]: { phase: "asking", targetHostId: target.hostId, targetProjectId: target.projectId, targetLabel: target.label, title } },
	}));
}

/** Moves this app saw end, so a reading taken before that cannot bring them back. */
const endedMoves = new Set<string>();

export const moveEnded = (transferId: string | undefined) => endedMoves.has(transferId ?? "");

/** Stops a move that is still waiting for its turn to end. */
export function cancelWaitingMove(key: string) {
	const move = useMoveStore.getState().moves[key];
	if (move?.phase !== "waiting") return;
	const drop = () => {
		if (useMoveStore.getState().moves[key]?.run !== move.run) return;
		if (move.transferId) endedMoves.add(move.transferId);
		clearMove(key);
	};
	if (!move.cancel) return drop();
	void move.cancel().then((stopped) => stopped && drop());
}

/** A chat's open question or approval is part of its turn; a terminal agent also reads as waiting once its turn is over. */
export const midTurn = (session: { mode?: string; activity?: { state?: string } | null } | undefined) => {
	const state = session?.activity?.state;
	return state === "active" || state === "blocked" || (state === "waiting_input" && session?.mode === "chat");
};

async function turnRunning(source: MoveInput["source"]): Promise<boolean> {
	const res = await source.client.GET("/api/v1/sessions/{sessionId}", { params: { path: { sessionId: source.sessionId } } });
	return midTurn(res.data?.session);
}

/** False when the daemon already started moving the session. */
async function cancelInDaemon(source: MoveInput["source"], transferId: string): Promise<boolean> {
	try {
		const res = await source.client.DELETE("/api/v1/sessions/{sessionId}/move", { params: { path: { sessionId: source.sessionId }, query: { transferId } } });
		if (!res.error) return true;
		if (apiErrorCode(res.error) !== "NO_MOVE") return false;
		// The daemon may have picked up an unfinished move under that move's ID.
		const now = await source.client.GET("/api/v1/sessions/{sessionId}/move", { params: { path: { sessionId: source.sessionId } } });
		return now.data ? now.data.move.state !== "waiting" && now.data.move.state !== "moving" : apiErrorCode(now.error) === "NO_MOVE";
	} catch {
		return false;
	}
}

export type RunMoveOptions = {
	/** Wait for the current turn to end, then move. */
	afterTurn?: boolean;
	/** End the current turn and move now. */
	stopTurn?: boolean;
	title?: string;
	onDone?: (result: MoveResult) => void;
	onFail?: (error: MoveError) => void;
	/** Someone cancelled the move while it waited. */
	onCancel?: (error: MoveError) => void;
};

/** Runs moveSession for one session, recording its progress in useMoveStore. */
export async function runMove(key: string, input: MoveInput, options: RunMoveOptions = {}): Promise<void> {
	// A second start while one runs, such as a double click, is ignored.
	const phase = useMoveStore.getState().moves[key]?.phase;
	if (phase === "waiting" || phase === "moving") return;
	const run = {};
	const current = () => useMoveStore.getState().moves[key]?.run === run;
	const set = (next: Partial<MoveState>) => {
		if (current()) update(key, next);
	};
	let settle: (transferId?: string) => void = () => {};
	/** The daemon's ID for this move once it has taken it; undefined when it never did. */
	const registered = new Promise<string | undefined>((resolve) => (settle = resolve));
	const cancel = async () => {
		const transferId = await registered;
		return transferId ? cancelInDaemon(input.source, transferId) : current() && useMoveStore.getState().moves[key]?.phase === "waiting";
	};
	const inDaemon = Boolean(input.follow) || daemonRuns(input);
	const waits = input.follow ? input.follow.state === "waiting" : options.afterTurn;
	useMoveStore.setState((state) => ({
		moves: {
			...state.moves,
			[key]: {
				run,
				phase: waits ? "waiting" : "moving",
				targetHostId: input.target.hostId,
				targetProjectId: input.target.projectId,
				targetLabel: input.target.label,
				title: options.title,
				...(inDaemon ? { cancel } : {}),
			},
		},
	}));
	for (let attempt = 0; ; attempt++) {
		// The daemon does its own waiting; it hands a turn back only when it cannot run the move.
		if (options.afterTurn && (!inDaemon || attempt > 0)) {
			set({ phase: "waiting", cancel: undefined });
			if (attempt > 0) await sleep(2000);
			while (current() && await turnRunning(input.source).catch(() => true)) await sleep(2000);
			if (!current()) return;
			set({ phase: "moving", step: "prepare", error: undefined });
		} else if (!waits) {
			set({ phase: "moving", step: "prepare", error: undefined });
		}
		try {
			const result = await moveSession({
				...input,
				stopTurn: options.stopTurn,
				afterTurn: options.afterTurn,
				onStep: (step) => set({ step }),
				onDaemonMove: ({ state, transferId }) => {
					settle(transferId);
					if (state === "waiting" || state === "moving") set({ phase: state, transferId });
				},
			});
			if (result.transferId) endedMoves.add(result.transferId);
			if (!current()) return;
			set({ phase: "done", result });
			options.onDone?.(result);
			return;
		} catch (error) {
			const moveError = error instanceof MoveError ? error : new MoveError(String(error), "prepare", false);
			// The user started another turn while this one waited: wait for that too.
			if (options.afterTurn && moveError.code === "TRANSFER_AGENT_BUSY" && current()) {
				settle();
				continue;
			}
			if (moveError.transferId) endedMoves.add(moveError.transferId);
			if (moveError.code === "MOVE_CANCELLED") {
				if (current()) clearMove(key);
				options.onCancel?.(moveError);
				return;
			}
			settle();
			if (!current()) return;
			// Already on its way to another computer: nothing failed, and the view shows that move.
			if (moveError.code === "SESSION_MOVING") clearMove(key);
			else set({ phase: "failed", error: moveError });
			options.onFail?.(moveError);
			return;
		}
	}
}

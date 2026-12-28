import { useRef, useState } from "react";
import { clientForSessionHost } from "../lib/host-clients";
import { askCancel, dropCancel, finishCancel, holdCancel, reportCancel, useUnfinishedMoveStore, type CancelledMove, type CancelOutcome } from "../lib/move-finish";
import { useCloudCp } from "./useCloudCp";

/** How long a dialog asks for an answer before it leaves the rest to useFinishUnfinishedMoves. */
const ANSWER_LIMIT_MS = 30_000;
const ASK_AGAIN_MS = 2_000;
/** How long a cancelled move's last request may take to end. */
const END_LIMIT_MS = 20_000;

/** A move a cancel ended, and how its session stands. */
export interface EndedMove {
	move: CancelledMove;
	outcome: CancelOutcome;
}

interface MoveRun {
	abort: AbortController;
	ended: Promise<void>;
	/** The session runs in its new place for good. */
	moved?: boolean;
	failure?: unknown;
	/** The cancel being decided now. */
	cancel?: Promise<EndedMove | undefined>;
	/** Ends run() even while the move's last request still hangs. */
	release?: () => void;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Asks until there is an answer, for as long as a dialog waits. */
async function answerTo<T>(ask: () => Promise<T | "retry">): Promise<T | "retry"> {
	for (const limit = Date.now() + ANSWER_LIMIT_MS; ; await pause(ASK_AGAIN_MS)) {
		const answer = await ask().catch(() => "retry" as const);
		if (answer !== "retry" || Date.now() >= limit) return answer;
	}
}

/**
 * Runs a move so that it can be cancelled. The Orchestrator the move runs on
 * decides whether it still can be. The app then ends its own steps and puts
 * the session back; useFinishUnfinishedMoves goes on with what got no answer.
 */
export function useMoveCancel() {
	const { client, userId } = useCloudCp();
	const [state, setState] = useState<"cancelling" | "too-late">();
	const current = useRef<MoveRun>(undefined);

	/** Resolves to undefined when a cancel ended the move. final: its result can no longer be cancelled. */
	const run = <T>(move: (signal: AbortSignal) => Promise<T>, final: (result: T) => boolean): Promise<T | undefined> =>
		new Promise<T | undefined>((resolve, reject) => {
			const abort = new AbortController();
			const work = move(abort.signal);
			const attempt: MoveRun = {
				abort,
				ended: work.then(
					(result) => {
						attempt.moved = final(result);
					},
					(failure: unknown) => {
						attempt.failure = failure;
					},
				),
				release: () => resolve(undefined),
			};
			current.current = attempt;
			setState(undefined);
			void attempt.ended
				.then(() => (attempt.moved ? undefined : attempt.cancel))
				.then(() => (abort.signal.aborted && !attempt.moved ? resolve(undefined) : work.then(resolve, reject)));
		}).finally(() => {
			current.current = undefined;
			setState(undefined);
		});

	const end = async (attempt: MoveRun, describe: (failure?: unknown) => CancelledMove): Promise<EndedMove | undefined> => {
		const store = useUnfinishedMoveStore.getState();
		const deps = { daemon: clientForSessionHost, cloud: client, accountId: userId };
		setState("cancelling");
		// Kept before anything is asked: an app that closes now goes on when it opens again.
		store.add(describe());
		const asked = await answerTo(async () => (attempt.moved ? "too-late" : askCancel(describe(), deps.daemon)));
		if (asked === "too-late" || typeof asked === "object") {
			store.remove(describe());
			setState(asked === "too-late" ? asked : undefined);
			if (asked !== "too-late") reportCancel(describe(), asked);
			return undefined;
		}
		attempt.abort.abort();
		const stopping = describe();
		// Cloud is asked at once, which ends the export the move still waits for, and again below: that export may have reached Cloud later.
		const stopped = asked === "cancelled" && stopping.kind === "cancel-here" ? finishCancel(stopping, deps) : undefined;
		await Promise.race([attempt.ended, pause(END_LIMIT_MS)]);
		await stopped;
		if (attempt.moved) {
			store.remove(stopping);
			setState("too-late");
			return undefined;
		}
		const move = describe(attempt.failure);
		store.add(move);
		const outcome = asked === "cancelled" ? await answerTo<CancelOutcome>(() => finishCancel(move, deps)) : asked;
		if (outcome !== "retry" && outcome !== "other-account") dropCancel(move);
		setState(undefined);
		attempt.release?.();
		return { move, outcome };
	};

	/** Resolves to undefined when the move goes on. describe: the move so far, and with its failure once it ended. */
	const cancel = (describe: (failure?: unknown) => CancelledMove): Promise<EndedMove | undefined> => {
		const attempt: MoveRun = current.current ?? { abort: new AbortController(), ended: Promise.resolve() };
		attempt.cancel ??= holdCancel(describe(), () => end(attempt, describe)).finally(() => {
			attempt.cancel = undefined;
		});
		return attempt.cancel;
	};

	return { state, run, cancel };
}

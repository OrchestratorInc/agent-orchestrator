import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MoveError, moveSession, type MoveInput, type MoveResult } from "./host-move";
import { cancelWaitingMove, moveEnded, moveKey, runMove, useMoveStore } from "./move-runner";

vi.mock("./host-move", async (importOriginal) => ({ ...(await importOriginal<typeof import("./host-move")>()), moveSession: vi.fn() }));

const result: MoveResult = { sessionId: "web-9", warnings: [], committed: true, transferId: "tr1", destination: { hostId: "host-b", label: "MacBook B", projectId: "web" }, resumed: true };

function input(states: string[]): MoveInput {
	let i = 0;
	const client = { GET: async () => ({ data: { session: { activity: { state: states[Math.min(i++, states.length - 1)] } } } }) } as never;
	return {
		source: { client, hostId: "host-a", sessionId: "web-3", label: "Studio" },
		target: { client, hostId: "host-b", label: "MacBook B", projectId: "web" },
	};
}

describe("runMove", () => {
	const key = moveKey(undefined, "web-3");
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.mocked(moveSession).mockReset();
		useMoveStore.setState({ moves: {} });
	});

	it("waits for the turn to end before moving", async () => {
		vi.mocked(moveSession).mockResolvedValue(result);
		const onDone = vi.fn();
		const run = runMove(key, input(["active", "active", "idle"]), { afterTurn: true, onDone });
		await vi.advanceTimersByTimeAsync(0);
		expect(useMoveStore.getState().moves[key].phase).toBe("waiting");
		expect(moveSession).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(4000);
		await run;
		expect(moveSession).toHaveBeenCalledTimes(1);
		expect(onDone).toHaveBeenCalledWith(result);
		expect(useMoveStore.getState().moves[key].phase).toBe("done");
	});

	it("goes back to waiting when a new turn starts before the move", async () => {
		vi.mocked(moveSession)
			.mockRejectedValueOnce(new MoveError("the agent is in the middle of a turn", "prepare", true, "TRANSFER_AGENT_BUSY"))
			.mockResolvedValueOnce(result);
		const run = runMove(key, input(["idle", "active", "idle"]), { afterTurn: true });
		await vi.advanceTimersByTimeAsync(4000);
		await run;
		expect(moveSession).toHaveBeenCalledTimes(2);
		expect(useMoveStore.getState().moves[key].phase).toBe("done");
	});

	it("passes stopTurn through and records a failure", async () => {
		vi.mocked(moveSession).mockRejectedValue(new MoveError("offline", "receive", true));
		const onFail = vi.fn();
		await runMove(key, input(["active"]), { stopTurn: true, onFail });
		expect(vi.mocked(moveSession).mock.calls[0][0]).toMatchObject({ stopTurn: true });
		expect(onFail).toHaveBeenCalled();
		expect(useMoveStore.getState().moves[key]).toMatchObject({ phase: "failed", error: { message: "offline" } });
	});

	it("starts one move when it is started twice at once", async () => {
		let finish: (value: MoveResult) => void = () => {};
		vi.mocked(moveSession).mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const first = runMove(key, input(["idle"]));
		const second = runMove(key, input(["idle"]));
		await second;
		finish(result);
		await first;
		expect(moveSession).toHaveBeenCalledTimes(1);
		expect(useMoveStore.getState().moves[key].phase).toBe("done");

		vi.mocked(moveSession).mockRejectedValueOnce(new MoveError("offline", "receive", true)).mockResolvedValueOnce(result);
		await runMove(key, input(["idle"]));
		await runMove(key, input(["idle"]));
		expect(moveSession).toHaveBeenCalledTimes(3);
	});

	it("does not start a cancelled move when its replacement starts", async () => {
		vi.mocked(moveSession).mockResolvedValue(result);
		const first = runMove(key, input(["active", "idle"]), { afterTurn: true });
		await vi.advanceTimersByTimeAsync(0);
		cancelWaitingMove(key);
		const next = input(["idle"]);
		next.target.hostId = "host-c";
		await runMove(key, next, { afterTurn: true });
		await vi.advanceTimersByTimeAsync(2000);
		await first;
		expect(moveSession).toHaveBeenCalledTimes(1);
		expect(vi.mocked(moveSession).mock.calls[0][0].target.hostId).toBe("host-c");
	});

	it("drops a queued move when it is cancelled", async () => {
		const run = runMove(key, input(["active"]), { afterTurn: true });
		await vi.advanceTimersByTimeAsync(0);
		cancelWaitingMove(key);
		await vi.advanceTimersByTimeAsync(2000);
		await run;
		expect(moveSession).not.toHaveBeenCalled();
		expect(useMoveStore.getState().moves[key]).toBeUndefined();
	});

	it("waits through a chat's open question, not a finished terminal turn", async () => {
		const asking = (mode: string) => {
			const move = input([]);
			move.source.client = { GET: async () => ({ data: { session: { mode, activity: { state: "waiting_input" } } } }) } as never;
			return move;
		};
		vi.mocked(moveSession).mockResolvedValue(result);
		void runMove(key, asking("chat"), { afterTurn: true });
		await vi.advanceTimersByTimeAsync(6000);
		expect(moveSession).not.toHaveBeenCalled();
		cancelWaitingMove(key);
		await runMove(key, asking("tui"), { afterTurn: true });
		expect(moveSession).toHaveBeenCalledTimes(1);
	});

	describe("run by the source's daemon", () => {
		const waiting = { state: "waiting", transferId: "tr-daemon", destination: { hostId: "host-b", label: "MacBook B", projectId: "web", sessionId: "" } } as const;
		const daemonInput = (answer: unknown) => {
			const move = input([]);
			move.source.client = { DELETE: async () => answer } as never;
			return { ...move, follow: waiting };
		};

		it("cancels there, and keeps showing a move that can no longer be cancelled", async () => {
			let settle: (error: MoveError) => void = () => {};
			vi.mocked(moveSession).mockImplementation((move) => {
				move.onDaemonMove?.(waiting);
				return new Promise((_, reject) => (settle = reject));
			});
			void runMove(key, daemonInput({ error: { code: "SESSION_MOVING" } }));
			cancelWaitingMove(key);
			await vi.advanceTimersByTimeAsync(0);
			expect(useMoveStore.getState().moves[key]).toMatchObject({ phase: "waiting", transferId: "tr-daemon" });
			expect(moveEnded("tr-daemon")).toBe(false);

			useMoveStore.setState({ moves: {} });
			const renamed = daemonInput(undefined);
			for (const state of ["moving", "done"]) {
				useMoveStore.setState({ moves: {} });
				renamed.source.client = { DELETE: async () => ({ error: { code: "NO_MOVE" } }), GET: async () => ({ data: { move: { ...waiting, state, transferId: "tr-earlier" } } }) } as never;
				void runMove(key, renamed);
				cancelWaitingMove(key);
				await vi.advanceTimersByTimeAsync(0);
				expect(useMoveStore.getState().moves[key]).toMatchObject({ phase: "waiting" });
			}

			useMoveStore.setState({ moves: {} });
			const onFail = vi.fn();
			const run = runMove(key, daemonInput({ data: { ok: true } }), { onFail });
			cancelWaitingMove(key);
			await vi.advanceTimersByTimeAsync(0);
			expect(useMoveStore.getState().moves[key]).toBeUndefined();
			expect(moveEnded("tr-daemon")).toBe(true);
			settle(new MoveError("Cancelled.", "prepare", true, "MOVE_CANCELLED", "tr-daemon"));
			await run;
			expect(onFail).not.toHaveBeenCalled();
			expect(useMoveStore.getState().moves[key]).toBeUndefined();
		});

		it("cancels a move once the daemon has taken it, not before", async () => {
			const cancelled = vi.fn(async () => ({ data: { ok: true } }));
			const queued = daemonInput(undefined);
			queued.source.client = { DELETE: cancelled } as never;
			let take = () => {};
			vi.mocked(moveSession).mockImplementation((move) => {
				take = () => move.onDaemonMove?.(waiting);
				return new Promise(() => {});
			});
			void runMove(key, queued);
			cancelWaitingMove(key);
			await vi.advanceTimersByTimeAsync(0);
			expect(cancelled).not.toHaveBeenCalled();
			expect(useMoveStore.getState().moves[key]).toMatchObject({ phase: "waiting" });
			take();
			await vi.advanceTimersByTimeAsync(0);
			expect(cancelled).toHaveBeenCalledWith(expect.anything(), { params: { path: { sessionId: queued.source.sessionId }, query: { transferId: "tr-daemon" } } });
			expect(useMoveStore.getState().moves[key]).toBeUndefined();
		});

		it("leaves no failure behind when the session is already on its way elsewhere", async () => {
			vi.mocked(moveSession).mockRejectedValue(new MoveError("This session moves to Studio when its turn ends.", "prepare", true, "SESSION_MOVING"));
			const onFail = vi.fn();
			await runMove(key, input([]), { onFail });
			expect(onFail).toHaveBeenCalled();
			expect(useMoveStore.getState().moves[key]).toBeUndefined();
		});
	});
});

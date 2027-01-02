import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { CloudCpError } from "./cloud-cp";
import {
	MAX_FINISH_AGE_MS, MAX_FINISH_ATTEMPTS, cancelSettled, cancelText, dropCancel, finishCancel, finishExpired, finishMove, resetFinishLoopForTests, useFinishUnfinishedMoves, useUnfinishedMoveStore, useUnsettledMoveHereStore, useUnsettledMoveStore, wasCancelled,
	type CancelledMove, type UnfinishedMove,
} from "./move-finish";

const { completeReply, cancelReply, cloudCp, completeCalls, completeGate } = vi.hoisted(() => ({
	completeReply: { current: {} as { error?: unknown; response?: { status: number } } },
	cancelReply: { current: {} as { error?: unknown; response?: { status: number } } },
	cloudCp: { current: { client: null as unknown, userId: "" } },
	// Each move/complete the hook sends, by session, and a gate that holds them in flight.
	completeCalls: [] as string[],
	completeGate: { current: Promise.resolve() },
}));
vi.mock("./host-clients", () => ({
	clientForSessionHost: () => ({
		POST: vi.fn(async (route: string, init: { params: { path: { sessionId: string } } }) => {
			if (route.endsWith("/move/cancel")) return cancelReply.current;
			completeCalls.push(init.params.path.sessionId);
			if (init.params.path.sessionId === "app-1") await completeGate.current;
			return completeReply.current;
		}),
	}),
}));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => cloudCp.current }));

const complete: UnfinishedMove = { kind: "complete", sessionId: "app-1", moveId: "m-1", orgId: "org-1", cloudSessionId: "cloud-9" };
const deleteCloud: UnfinishedMove = { kind: "delete-cloud", orgId: "org-1", cloudSessionId: "cloud-9" };

function daemon(reply: { error?: unknown; response?: { status: number } }) {
	const POST = vi.fn(async () => reply);
	return { POST, factory: () => ({ POST }) as never };
}

describe("finishMove", () => {
	it("records a move on this computer, and is done when there is nothing left to record", async () => {
		const ok = daemon({});
		expect(await finishMove(complete, { daemon: ok.factory, cloud: null })).toBe("done");
		expect(ok.POST).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/move/complete", {
			params: { path: { sessionId: "app-1" } },
			signal: expect.any(AbortSignal),
			body: { moveId: "m-1", orgId: "org-1", sessionId: "cloud-9" },
		});
		expect(await finishMove(complete, { daemon: daemon({ error: { code: "SESSION_MOVED" } }).factory, cloud: null })).toBe("done");
		expect(await finishMove(complete, { daemon: daemon({ error: { code: "INTERNAL" }, response: { status: 500 } }).factory, cloud: null })).toBe("retry");
	});

	it("stops on a refusal retrying cannot change", async () => {
		const refused = daemon({ error: { code: "MOVE_DESTINATION_INVALID", message: "moveId, orgId and sessionId are required" }, response: { status: 400 } });
		expect(await finishMove(complete, { daemon: refused.factory, cloud: null })).toEqual({ failed: "moveId, orgId and sessionId are required" });
		for (const status of [403, 409, 422]) {
			const refuse = vi.fn(async () => { throw new CloudCpError("refused", { status }); });
			expect(await finishMove(deleteCloud, { daemon: daemon({}).factory, cloud: { deleteSession: refuse } })).toEqual({ failed: "refused" });
		}
		// A refusal that says a retry is safe, and a timeout, are retried.
		const notCaptured = vi.fn(async () => { throw new CloudCpError("not captured", { status: 422, code: "MOVE_TRANSCRIPT_NOT_CAPTURED" }); });
		expect(await finishMove(deleteCloud, { daemon: daemon({}).factory, cloud: { deleteSession: notCaptured } })).toBe("retry");
		const timeout = vi.fn(async () => { throw new CloudCpError("timeout", { status: 504, code: "WORKER_TIMEOUT" }); });
		expect(await finishMove(deleteCloud, { daemon: daemon({}).factory, cloud: { deleteSession: timeout } })).toBe("retry");
	});

	it("deletes only the copy a move left, and keeps one used again since", async () => {
		const deleted = vi.fn(async () => ({}) as never);
		const move = { ...deleteCloud, exportMoveId: "exp-1" };
		expect(await finishMove(move, { daemon: daemon({}).factory, cloud: { deleteSession: deleted } })).toBe("done");
		expect(deleted).toHaveBeenCalledWith("org-1", "cloud-9", { moveId: "exp-1" });
		const inUse = vi.fn(async () => { throw new CloudCpError("used again", { status: 409, code: "MOVE_COPY_IN_USE" }); });
		expect(await finishMove(move, { daemon: daemon({}).factory, cloud: { deleteSession: inUse } })).toBe("kept");
	});

	it("leaves a Cloud copy alone under another account, never reading its 404 as deleted", async () => {
		const gone = vi.fn(async () => { throw new CloudCpError("gone", { status: 404 }); });
		const mine = { ...deleteCloud, accountId: "user-a" };
		expect(await finishMove(mine, { daemon: daemon({}).factory, cloud: { deleteSession: gone }, accountId: "user-b" })).toBe("other-account");
		expect(await finishMove(mine, { daemon: daemon({}).factory, cloud: null, accountId: "" })).toBe("other-account");
		expect(gone).not.toHaveBeenCalled();
		expect(await finishMove(mine, { daemon: daemon({}).factory, cloud: { deleteSession: gone }, accountId: "user-a" })).toBe("done");
	});

	it("deletes the Cloud session a move left, and is done once Cloud no longer has it", async () => {
		const deleted = vi.fn(async () => ({}) as never);
		expect(await finishMove(deleteCloud, { daemon: daemon({}).factory, cloud: { deleteSession: deleted } })).toBe("done");
		expect(deleted).toHaveBeenCalledWith("org-1", "cloud-9");
		const gone = vi.fn(async () => { throw new CloudCpError("gone", { status: 404 }); });
		expect(await finishMove(deleteCloud, { daemon: daemon({}).factory, cloud: { deleteSession: gone } })).toBe("done");
		const down = vi.fn(async () => { throw new CloudCpError("down", { status: 503 }); });
		expect(await finishMove(deleteCloud, { daemon: daemon({}).factory, cloud: { deleteSession: down } })).toBe("retry");
		expect(await finishMove(deleteCloud, { daemon: daemon({}).factory, cloud: null })).toBe("retry");
	});
});

describe("finishCancel", () => {
	const toCloud: CancelledMove = { kind: "cancel", sessionId: "app-1", moveId: "m-1", orgId: "org-1", accountId: "user-a", title: "Fix login", branch: "feat/x", agentWasRunning: true };
	const toHere: CancelledMove = { kind: "cancel-here", cloudSessionId: "cloud-9", moveId: "m-2", orgId: "org-1", accountId: "user-a", title: "Fix login", branch: "feat/x", exportAsked: true, exportMoveId: "exp-1" };
	const refuse = (status: number, code?: string) => async () => { throw new CloudCpError(code ?? "refused", { status, code }); };
	// Both sides record what they were asked, in order.
	function sides(cloudReplies: Partial<Record<"createSession" | "deleteSession" | "cancelSessionMove" | "getSession", () => Promise<unknown>>> = {}, daemonReplies: Record<string, { error?: unknown; response?: { status: number } }> = {}) {
		const asked: string[] = [];
		const POST = vi.fn(async (route: string) => {
			const name = route.split("/").at(-1)!;
			asked.push(name);
			return daemonReplies[name] ?? {};
		});
		const call = (name: "createSession" | "deleteSession" | "cancelSessionMove" | "getSession", answer: unknown) =>
			vi.fn(async (..._args: unknown[]) => {
				asked.push(name);
				return (cloudReplies[name] ?? (async () => answer))();
			});
		const cloud = {
			createSession: call("createSession", { session: { id: "cloud-9" } }),
			deleteSession: call("deleteSession", {}),
			cancelSessionMove: call("cancelSessionMove", { branchMayBePushed: true, agentStopped: false }),
			getSession: call("getSession", { session: { id: "cloud-9", isTerminated: false } }),
		};
		return { asked, POST, cloud, deps: { daemon: () => ({ POST }) as never, cloud: cloud as never, accountId: "user-a" } };
	}

	beforeEach(() => {
		resetFinishLoopForTests();
		useUnfinishedMoveStore.setState({ moves: [] });
		useUnsettledMoveStore.setState({ moves: {} });
	});

	it("keeps a cancelled move where an older app, which would delete its Cloud session, does not look", async () => {
		useUnfinishedMoveStore.getState().add(complete);
		useUnfinishedMoveStore.getState().add(toHere);
		expect(JSON.parse(window.localStorage.getItem("ao.move.unfinished") ?? "null")).toMatchObject([{ kind: "complete", moveId: "m-1" }]);
		vi.resetModules();
		const reopened = await import("./move-finish");
		expect(reopened.useUnfinishedMoveStore.getState().moves).toMatchObject([{ kind: "complete", moveId: "m-1" }, { kind: "cancel-here", moveId: "m-2" }]);
	});

	it("starts the agent here again only once the Cloud session the move made is gone", async () => {
		const made = sides();
		expect(await finishCancel({ ...toCloud, cloudSessionId: "cloud-9", createKey: "key-2" }, made.deps)).toEqual({ agentStopped: false });
		expect(made.asked).toEqual(["cancel", "deleteSession", "resume-agent"]);
		expect(made.cloud.deleteSession.mock.calls[0]).toMatchObject(["org-1", "cloud-9", { moveId: "key-2" }]);
		const alreadyGone = sides({ deleteSession: refuse(404) });
		expect(await finishCancel({ ...toCloud, cloudSessionId: "cloud-9" }, alreadyGone.deps)).toEqual({ agentStopped: false });
		expect(alreadyGone.asked.at(-1)).toBe("resume-agent");
	});

	it.each([
		["does not answer", refuse(0), "retry"],
		["fails", refuse(503), "retry"],
		["refuses", refuse(403), { failed: "refused" }],
	])("leaves the agent here stopped while Cloud %s to delete that session", async (_, deleteSession, outcome) => {
		const side = sides({ deleteSession });
		expect(await finishCancel({ ...toCloud, cloudSessionId: "cloud-9" }, side.deps)).toEqual(outcome);
		expect(side.asked).toEqual(["cancel", "deleteSession"]);
	});

	it("keeps a Cloud session someone worked in, starts no second agent, and lets the person choose", async () => {
		const side = sides({ deleteSession: refuse(409, "MOVE_COPY_IN_USE") });
		const move = { ...toCloud, cloudSessionId: "cloud-9" };
		const outcome = await finishCancel(move, side.deps);
		expect(outcome).toBe("in-use");
		expect(side.asked).toEqual(["cancel", "deleteSession"]);
		expect(cancelText(move, outcome)).toMatchObject({ body: expect.stringContaining("Archive the copy you don't need"), keep: true });
	});

	it.each([
		["the session is gone", refuse(404), { agentStopped: false }],
		["the session was archived", async () => ({ session: { id: "cloud-9", isTerminated: true } }), { agentStopped: false }],
		["Cloud does not answer", refuse(0), "retry"],
		["Cloud cannot cancel", undefined, { failed: "This Orchestrator Cloud can't cancel a move. The session stays in the cloud, but its agent is stopped. Restart it from the session." }],
	])("takes a 404 to the cancel for what the session says: %s", async (_, getSession, outcome) => {
		const side = sides({ cancelSessionMove: refuse(404), getSession });
		expect(await finishCancel(toHere, side.deps)).toEqual(outcome);
		expect(side.asked).toEqual(["cancel", "cancelSessionMove", "getSession"]);
	});

	describe("after a create that got no answer", () => {
		const request = { projectId: "cloud-proj", kind: "worker", harness: "claude-code", displayName: "Fix login" } as never;
		beforeEach(() => useUnsettledMoveStore.setState({ moves: { ":app-1": { moveId: "m-1", orgId: "org-1", request, key: "key-1" } } }));

		it("asks for the session it may have made, and deletes it", async () => {
			const side = sides();
			expect(await finishCancel(toCloud, side.deps)).toEqual({ agentStopped: false });
			expect(side.asked).toEqual(["cancel", "createSession", "deleteSession", "resume-agent"]);
			expect(side.cloud.createSession.mock.calls[0]).toMatchObject(["org-1", request, { idempotencyKey: "key-1" }]);
			expect(side.cloud.deleteSession.mock.calls[0]).toMatchObject(["org-1", "cloud-9", { moveId: "key-1" }]);
		});

		it.each([
			["branch_in_use", 409, ["cancel", "createSession", "resume-agent"]],
			["PLAN_REQUIRED", 402, ["cancel", "createSession", "resume-agent"]],
			["IDEMPOTENCY_CONFLICT", 409, ["cancel", "createSession"]],
			["SESSION_MODE_UNSUPPORTED", 409, ["cancel", "createSession"]],
		])("takes %s for the right answer about whether one was made", async (code, status, asked) => {
			const side = sides({ createSession: refuse(status, code) });
			await finishCancel(toCloud, side.deps);
			expect(side.asked).toEqual(asked);
		});
	});

	it("does not start an agent that was not running when the move began", async () => {
		const side = sides();
		expect(await finishCancel({ ...toCloud, agentWasRunning: false }, side.deps)).toEqual({ agentStopped: false });
		expect(side.asked).toEqual(["cancel"]);
	});

	it("says the agent here is still stopped when it does not start, and waits while it is busy", async () => {
		const refused = sides({}, { "resume-agent": { error: { code: "INTERNAL" }, response: { status: 500 } } });
		expect(await finishCancel(toCloud, refused.deps)).toEqual({ agentStopped: true });
		const running = sides({}, { "resume-agent": { error: { code: "AGENT_NOT_EXITED" }, response: { status: 409 } } });
		expect(await finishCancel(toCloud, running.deps)).toEqual({ agentStopped: false });
		for (const code of ["SESSION_OPERATION_IN_PROGRESS", "AGENT_RESUME_IN_PROGRESS"]) {
			const busy = sides({}, { "resume-agent": { error: { code }, response: { status: 409 } } });
			expect(await finishCancel(toCloud, busy.deps)).toBe("retry");
		}
	});

	it("starts the Cloud agent again only once this computer has cancelled the move", async () => {
		const side = sides();
		expect(await finishCancel(toHere, side.deps)).toEqual({ agentStopped: false, mayBePushed: true });
		expect(side.asked).toEqual(["cancel", "cancelSessionMove"]);
		expect(side.cloud.cancelSessionMove.mock.calls[0].slice(0, 3)).toEqual(["org-1", "cloud-9", "exp-1"]);
		const untouched = sides();
		expect(await finishCancel({ ...toHere, exportAsked: false }, untouched.deps)).toEqual({ agentStopped: false });
		expect(untouched.asked).toEqual(["cancel"]);
	});

	it.each([
		["too late", { error: { code: "MOVE_TOO_LATE" }, response: { status: 409 } }, "too-late"],
		["without an answer", { error: undefined, response: { status: 503 } }, "retry"],
		["refused by an older Orchestrator", { error: { message: "404 page not found" }, response: { status: 404 } }, { failed: "404 page not found" }],
	])("touches nothing in Cloud and starts no agent when the cancel is %s", async (_, cancel, outcome) => {
		for (const move of [{ ...toCloud, cloudSessionId: "cloud-9" }, toHere]) {
			const side = sides({}, { cancel: { ...cancel, error: cancel.error ?? { code: "UPSTREAM_UNAVAILABLE" } } });
			expect(await finishCancel(move, side.deps)).toEqual(outcome);
			expect(side.asked).toEqual(["cancel"]);
			expect(wasCancelled(move.moveId)).toBe(false);
		}
	});

	it("waits for the account that made the move before it touches Cloud", async () => {
		for (const move of [{ ...toCloud, cloudSessionId: "cloud-9" }, toHere]) {
			const side = sides();
			expect(await finishCancel(move, { ...side.deps, accountId: "user-b" })).toBe("other-account");
			expect(side.asked).toEqual(["cancel"]);
		}
	});

	it("asks again while another desktop's move holds the session, which can still fail", async () => {
		const side = sides({}, { "resume-agent": { error: { code: "SESSION_MOVING" }, response: { status: 409 } } });
		expect(await finishCancel(toCloud, side.deps)).toBe("retry");
		const moved = sides({}, { "resume-agent": { error: { code: "SESSION_MOVED" }, response: { status: 409 } } });
		expect(await finishCancel(toCloud, moved.deps)).toEqual({ agentStopped: false });
		expect(side.POST).toHaveBeenLastCalledWith(expect.stringContaining("resume-agent"), expect.objectContaining({ params: { path: { sessionId: "app-1" }, query: { cancelledMoveId: "m-1" } } }));
	});

	it("lets a late answer change what the move saved only until its session is back", async () => {
		useUnfinishedMoveStore.getState().add(toCloud);
		await finishCancel(toCloud, sides().deps);
		expect(cancelSettled("m-1")).toBe(false);
		dropCancel(toCloud);
		expect(cancelSettled("m-1")).toBe(true);
	});

	it("puts a session back once, however many ask", async () => {
		const side = sides();
		const move = { ...toCloud, cloudSessionId: "cloud-9" };
		await Promise.all([finishCancel(move, side.deps), finishCancel(move, side.deps)]);
		expect(side.asked).toEqual(["cancel", "deleteSession", "resume-agent"]);
	});
});

describe("finishExpired", () => {
	it("gives up after a day or too many tries", () => {
		const now = 1_000_000_000;
		expect(finishExpired({ ...complete, addedAt: now - 1000, attempts: 3 }, now)).toBe(false);
		expect(finishExpired({ ...complete, addedAt: now - MAX_FINISH_AGE_MS, attempts: 3 }, now)).toBe(true);
		expect(finishExpired({ ...complete, addedAt: now, attempts: MAX_FINISH_ATTEMPTS }, now)).toBe(true);
		// An entry saved before these fields existed starts counting now.
		expect(finishExpired(complete, now)).toBe(false);
	});
});

describe("useFinishUnfinishedMoves", () => {
	beforeEach(() => {
		resetFinishLoopForTests();
		completeCalls.length = 0;
		completeGate.current = Promise.resolve();
	});

	it("finishes other sessions and cancels while one waits, without repeating in-flight work", async () => {
		completeReply.current = {};
		useUnfinishedMoveStore.setState({ moves: [] });
		const second: UnfinishedMove = { ...complete, sessionId: "app-2", moveId: "m-2" };
		useUnfinishedMoveStore.getState().add(complete);
		useUnfinishedMoveStore.getState().add(second);
		cancelReply.current = {};
		useUnfinishedMoveStore.getState().add({ kind: "cancel", sessionId: "app-3", moveId: "m-3", orgId: "org-1", agentWasRunning: false, title: "Third" });
		let release = () => {};
		completeGate.current = new Promise<void>((resolve) => { release = resolve; });
		cloudCp.current = { client: null, userId: "" };
		const { rerender, unmount } = renderHook(() => useFinishUnfinishedMoves());
		await waitFor(() => expect(useUnfinishedMoveStore.getState().moves).toMatchObject([{ moveId: "m-1" }]));
		// The effect re-runs while the first loop still waits on app-1: a new
		// client, as after a sign-in, re-keys it.
		cloudCp.current = { client: {}, userId: "user-1" };
		rerender();
		release();
		await waitFor(() => expect(useUnfinishedMoveStore.getState().moves).toEqual([]));
		expect(completeCalls).toEqual(["app-1", "app-2"]);
		unmount();
		cloudCp.current = { client: null, userId: "" };
	});

	it("retries a completion even if its transport ignores the timeout", async () => {
		vi.useFakeTimers();
		completeReply.current = {};
		completeGate.current = new Promise(() => {});
		useUnfinishedMoveStore.setState({ moves: [] });
		useUnfinishedMoveStore.getState().add(complete);
		const { unmount } = renderHook(() => useFinishUnfinishedMoves());
		try {
			completeGate.current = Promise.resolve();
			await act(async () => { await vi.advanceTimersByTimeAsync(31 * 60_000); });
			expect(completeCalls).toEqual(["app-1", "app-1"]);
			expect(useUnfinishedMoveStore.getState().moves).toEqual([]);
		} finally {
			unmount();
			vi.useRealTimers();
		}
	});

	it("says once that it stopped, and drops a move refused for good", async () => {
		completeReply.current = { error: { code: "MOVE_DESTINATION_INVALID", message: "moveId, orgId and sessionId are required" }, response: { status: 400 } };
		useUiStore.setState({ globalToast: null });
		useUnfinishedMoveStore.setState({ moves: [] });
		useUnfinishedMoveStore.getState().add(complete);
		const { unmount } = renderHook(() => useFinishUnfinishedMoves());
		await waitFor(() => expect(useUnfinishedMoveStore.getState().moves).toEqual([]));
		expect(useUiStore.getState().globalToast).toMatchObject({
			title: "Orchestrator stopped trying to archive a session that moved to the cloud. Archive it on this computer.",
			body: "moveId, orgId and sessionId are required",
		});
		unmount();
	});

	it("drops a move that kept failing for a day", async () => {
		completeReply.current = { error: { code: "INTERNAL" }, response: { status: 500 } };
		useUiStore.setState({ globalToast: null });
		useUnfinishedMoveStore.setState({ moves: [] });
		useUnfinishedMoveStore.getState().add({ ...complete, addedAt: Date.now() - MAX_FINISH_AGE_MS });
		const { unmount } = renderHook(() => useFinishUnfinishedMoves());
		await waitFor(() => expect(useUnfinishedMoveStore.getState().moves).toEqual([]));
		expect(useUiStore.getState().globalToast?.body).toBeUndefined();
		unmount();
	});

	it.each([
		["MOVE_FOLDER_BUSY", "A rebase is unfinished in /w/app-1."],
		["MOVE_NOT_SETTLED", "Could not verify the pushed commit on GitHub."],
	])("waits a day for %s and gives the reason now and at expiry", async (code, message) => {
		completeReply.current = { error: { code, message }, response: { status: 503 } };
		useUiStore.setState({ globalToast: null });
		useUnfinishedMoveStore.setState({ moves: [] });
		useUnfinishedMoveStore.getState().add({ ...complete, attempts: MAX_FINISH_ATTEMPTS - 1 });
		const first = renderHook(() => useFinishUnfinishedMoves());
		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toBe(message));
		expect(useUnfinishedMoveStore.getState().moves).toMatchObject([{ sessionId: "app-1", attempts: MAX_FINISH_ATTEMPTS - 1 }]);
		first.unmount();
		resetFinishLoopForTests();
		useUiStore.setState({ globalToast: null });
		useUnfinishedMoveStore.setState({ moves: [{ ...complete, addedAt: Date.now() - MAX_FINISH_AGE_MS }] });
		const { unmount } = renderHook(() => useFinishUnfinishedMoves());
		await waitFor(() => expect(useUnfinishedMoveStore.getState().moves).toEqual([]));
		expect(useUiStore.getState().globalToast).toMatchObject({
			title: "Orchestrator stopped trying to archive a session that moved to the cloud. Archive it on this computer.",
			body: message,
		});
		unmount();
	});

	it("names the folder that is busy now, and stops once none is", async () => {
		const busy = (message: string) => ({ error: { code: "MOVE_FOLDER_BUSY", message }, response: { status: 503 } });
		const shown = () => useUiStore.getState().globalToasts.map((toast) => toast.body);
		useUiStore.getState().clearGlobalToast();
		useUnfinishedMoveStore.setState({ moves: [] });
		useUnfinishedMoveStore.getState().add(complete);
		for (const [reply, bodies] of [[busy("api is busy"), ["api is busy"]], [busy("docs is busy"), ["docs is busy"]], [{}, []]] as const) {
			completeReply.current = reply;
			const { unmount } = renderHook(() => useFinishUnfinishedMoves());
			await waitFor(() => expect(shown()).toEqual(bodies));
			unmount();
		}
		expect(useUnfinishedMoveStore.getState().moves).toEqual([]);
	});

	it("stops retrying and says so once when the Cloud copy was used again", async () => {
		const deleteSession = vi.fn(async () => { throw new CloudCpError("used again", { status: 409, code: "MOVE_COPY_IN_USE" }); });
		cloudCp.current = { client: { deleteSession }, userId: "user-a" };
		useUiStore.setState({ globalToast: null });
		useUnfinishedMoveStore.setState({ moves: [] });
		useUnfinishedMoveStore.getState().add({ ...deleteCloud, accountId: "user-a", exportMoveId: "exp-1" });
		const { unmount } = renderHook(() => useFinishUnfinishedMoves());
		await waitFor(() => expect(useUnfinishedMoveStore.getState().moves).toEqual([]));
		expect(useUiStore.getState().globalToast?.title).toBe(
			"Orchestrator kept the Cloud copy of a session that moved to this computer, because it was used again after the move. Archive it in the cloud if you don't need it.",
		);
		expect(deleteSession).toHaveBeenCalledTimes(1);
		unmount();
		cloudCp.current = { client: null, userId: "" };
	});

	it("keeps a move for another account, says so once, and does not count tries", async () => {
		const deleteSession = vi.fn(async () => ({}));
		cloudCp.current = { client: { deleteSession }, userId: "user-b" };
		useUiStore.setState({ globalToast: null });
		useUnfinishedMoveStore.setState({ moves: [] });
		useUnfinishedMoveStore.getState().add({ ...deleteCloud, accountId: "user-a" });
		const { unmount } = renderHook(() => useFinishUnfinishedMoves());
		await waitFor(() => expect(useUiStore.getState().globalToast?.title).toBe(
			"A move to this computer is unfinished for another Orchestrator Cloud account. Sign in to that account to delete its Cloud copy.",
		));
		expect(deleteSession).not.toHaveBeenCalled();
		expect(useUnfinishedMoveStore.getState().moves).toMatchObject([{ accountId: "user-a", attempts: 0 }]);
		unmount();
		cloudCp.current = { client: null, userId: "" };
	});

	describe("a cancelled move an app that closed left behind", () => {
		const cancelled: CancelledMove = { kind: "cancel-here", cloudSessionId: "cloud-9", moveId: "m-2", orgId: "org-1", accountId: "user-a", title: "Fix login", branch: "feat/x", exportAsked: true, exportMoveId: "exp-2" };
		const cancelSessionMove = vi.fn();
		beforeEach(() => {
			cancelReply.current = {};
			cancelSessionMove.mockReset().mockResolvedValue({ branchMayBePushed: false, agentStopped: false });
			cloudCp.current = { client: { cancelSessionMove }, userId: "user-a" };
			useUiStore.setState({ globalToast: null });
			useUnfinishedMoveStore.setState({ moves: [] });
			useUnfinishedMoveStore.getState().add(cancelled);
			useUnsettledMoveHereStore.setState({ moves: { "org-1:cloud-9": { moveId: "m-2", projectId: "app" } } });
			return () => {
				cloudCp.current = { client: null, userId: "" };
			};
		});

		it("is finished, and said once", async () => {
			const { unmount } = renderHook(() => useFinishUnfinishedMoves());
			await waitFor(() => expect(useUnfinishedMoveStore.getState().moves).toEqual([]));
			expect(cancelSessionMove).toHaveBeenCalledTimes(1);
			expect(useUnsettledMoveHereStore.getState().moves).toEqual({});
			expect(useUiStore.getState().globalToast).toMatchObject({ title: "Move cancelled", body: "Fix login stays in the cloud, as it was." });
			unmount();
		});

		it("still lets the move be finished when the session already runs here", async () => {
			cancelReply.current = { error: { code: "MOVE_TOO_LATE" }, response: { status: 409 } };
			const { unmount } = renderHook(() => useFinishUnfinishedMoves());
			await waitFor(() => expect(useUnfinishedMoveStore.getState().moves).toEqual([]));
			expect(cancelSessionMove).not.toHaveBeenCalled();
			expect(useUnsettledMoveHereStore.getState().moves["org-1:cloud-9"]).toMatchObject({ moveId: "m-2" });
			expect(useUiStore.getState().globalToast?.title).toBe("The session already runs on this computer, so the move can't be cancelled any more.");
			unmount();
		});

		it("is tried again while Cloud does not answer", async () => {
			cancelSessionMove.mockRejectedValue(new CloudCpError("offline", { status: 0 }));
			const { unmount } = renderHook(() => useFinishUnfinishedMoves());
			await waitFor(() => expect(useUnfinishedMoveStore.getState().moves).toMatchObject([{ moveId: "m-2", attempts: 1 }]));
			expect(wasCancelled("m-2")).toBe(true);
			expect(useUiStore.getState().globalToast).toBeNull();
			unmount();
		});
	});

	it("keeps retrying a move that may still work, counting each try", async () => {
		completeReply.current = { error: { code: "INTERNAL" }, response: { status: 500 } };
		useUnfinishedMoveStore.setState({ moves: [] });
		useUnfinishedMoveStore.getState().add(complete);
		const { unmount } = renderHook(() => useFinishUnfinishedMoves());
		await waitFor(() => expect(useUnfinishedMoveStore.getState().moves[0]?.attempts).toBe(1));
		unmount();
	});
});

import { act, createElement } from "react";
import TestRenderer from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const board = vi.hoisted(() => ({ sessions: [] as Record<string, unknown>[] }));
vi.mock("../store", () => ({ useAppSelector: <T,>(selector: (state: typeof board) => T) => selector(board) }));

import { useWaitsOnAgents } from "./useWaitsOnAgents";

const spawned = (subagent: boolean) => ({ kind: "activity", activityKind: "ao_action", detail: { action: "session.spawned", subagent } });
const chat = (turn: string, items: unknown[] = []) => ({ controller: { state: turn === "running" ? "busy" : "ready" }, turns: [{ id: "t", state: turn }], items }) as never;
const orchestrator = (status: string) => ({ id: "orch", status, isTerminal: false }) as never;

let waits: boolean;
let tree: TestRenderer.ReactTestRenderer | undefined;
const Probe = ({ link, snapshot }: { link: never; snapshot: never }) => { waits = useWaitsOnAgents(link, snapshot); return null; };
const show = async (link: never, snapshot: never) => {
	await act(async () => { const next = createElement(Probe, { link, snapshot }); tree ? tree.update(next) : (tree = TestRenderer.create(next)); });
	await act(async () => { vi.advanceTimersByTime(2_000); });
	return waits;
};

describe("an orchestrator waiting on the agents it started", () => {
	beforeEach(() => { vi.useFakeTimers(); board.sessions = []; });
	afterEach(() => { act(() => tree?.unmount()); tree = undefined; vi.useRealTimers(); });

	it("waits once its turn is over, while a subagent keeps it working, and stops when that ends", async () => {
		expect(await show(orchestrator("working"), chat("running", [spawned(true)]))).toBe(false);
		expect(await show(orchestrator("working"), chat("completed", [spawned(true)]))).toBe(true);
		expect(await show(orchestrator("idle"), chat("completed", [spawned(true)]))).toBe(false);
	});

	it("waits on its own workers, not another's, nor on a status with no agent behind it", async () => {
		board.sessions = [{ id: "w", parentSessionId: "other", status: "working" }];
		expect(await show(orchestrator("working"), chat("completed", [spawned(false)]))).toBe(false);
		board.sessions = [{ id: "w", parentSessionId: "orch", status: "working" }];
		expect(await show(orchestrator("idle"), chat("completed"))).toBe(true);
	});
});

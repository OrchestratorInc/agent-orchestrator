import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, getComputerUseTimeline } from "./api";
import { useComputerUseActivity } from "./useComputerUseActivity";

vi.mock("./config", () => ({ machineIdentity: (config: { hostId: string }) => config.hostId }));
vi.mock("./api", () => ({ getComputerUseTimeline: vi.fn(), ApiError: class extends Error { constructor(readonly status: number, message: string) { super(message); } } }));

const config = { host: "lab", hostId: "one", httpPort: "3011", muxPort: "3011", password: "test" };
const read = vi.mocked(getComputerUseTimeline);
let renderer: ReactTestRenderer;
const turn = { id: "turn-1", state: "running" as const, requestedAt: "2026-12-17T12:00:00Z", startedAt: "2026-12-17T12:01:00.500Z" };
const earlier = { id: "earlier", tool: "click", at: "2026-12-17T11:00:00Z", ok: true, screenshots: [] };
const step = { id: "step", tool: "click", at: "2026-12-17T12:01:10Z", ok: true, screenshots: [] };
let refresh = () => {};
function Probe({ visible = true, running = true, server = config, current = turn, agent }: { visible?: boolean; running?: boolean; server?: typeof config; current?: typeof turn | Omit<typeof turn, "startedAt">; agent?: string }) {
	const activity = useComputerUseActivity(server, "worker", visible, running ? current : undefined, agent);
	refresh = activity.refresh;
	return `${activity.hasSteps ? "menu" : "-"} ${activity.active ? "pill" : "-"}`;
}
const shown = () => renderer.toJSON();

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	read.mockReset().mockResolvedValue([]);
});
afterEach(() => {
	act(() => renderer.unmount());
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("reads a session without steps once and lists it when a turn ends", async () => {
	await act(async () => { renderer = create(<Probe />); });
	expect(shown()).toBe("- -");
	await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
	expect(read).toHaveBeenCalledTimes(1);
	read.mockResolvedValue([step]);
	await act(async () => renderer.update(<Probe running={false} />));
	expect(read).toHaveBeenCalledTimes(2);
	expect(shown()).toBe("menu -");
});

it("polls a session with steps until the running turn makes one, and never carries it to another computer", async () => {
	read.mockResolvedValue([earlier]);
	await act(async () => { renderer = create(<Probe />); });
	expect(shown()).toBe("menu -");
	read.mockResolvedValue([earlier, step]);
	await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
	expect(shown()).toBe("menu pill");
	await act(async () => { await vi.advanceTimersByTimeAsync(32_000); });
	expect(read).toHaveBeenCalledTimes(2);
	read.mockResolvedValue([]);
	await act(async () => renderer.update(<Probe server={{ ...config, hostId: "two" }} />));
	expect(shown()).toBe("- -");
});

it("reads on refresh while the menu sheet holds the chat's focus", async () => {
	await act(async () => { renderer = create(<Probe />); });
	expect(shown()).toBe("- -");
	// The sheet opens: the chat is no longer visible, so nothing polls.
	read.mockResolvedValue([step]);
	await act(async () => {
		refresh();
		renderer.update(<Probe visible={false} />);
	});
	expect(read).toHaveBeenCalledTimes(2);
	expect(shown()).toBe("menu pill");
});

it("reads a terminal again when the agent's activity changes, without leaving the screen", async () => {
	await act(async () => { renderer = create(<Probe running={false} agent="active" />); });
	expect(shown()).toBe("- -");
	await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000); });
	expect(read).toHaveBeenCalledTimes(1);
	read.mockResolvedValue([step]);
	await act(async () => renderer.update(<Probe running={false} agent="waiting_input" />));
	expect(read).toHaveBeenCalledTimes(2);
	expect(shown()).toBe("menu -");
});

it("skips hidden chats", async () => {
	await act(async () => { renderer = create(<Probe visible={false} />); });
	await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
	expect(read).not.toHaveBeenCalled();
});

it("hides the pill when the turn ends and holds the next turn to its real start", async () => {
	read.mockResolvedValue([step]);
	await act(async () => { renderer = create(<Probe />); });
	expect(shown()).toBe("menu pill");
	await act(async () => renderer.update(<Probe running={false} />));
	expect(shown()).toBe("menu -");
	// Queued before the step, and not started yet: its request time is no boundary.
	const { startedAt: _startedAt, ...queued } = turn;
	await act(async () => renderer.update(<Probe current={{ ...queued, id: "turn-2", requestedAt: "2026-12-17T12:01:05Z" }} />));
	expect(shown()).toBe("menu -");
	// Started in the same second as an earlier step, but after it.
	await act(async () => renderer.update(<Probe current={{ ...turn, id: "turn-2", startedAt: "2026-12-17T12:01:10.400Z" }} />));
	expect(shown()).toBe("menu -");
});

it.each([401, 404])("stops after a refusal or missing route (%i)", async (status) => {
	read.mockResolvedValueOnce([earlier]).mockRejectedValue(new ApiError(status, "Unavailable"));
	await act(async () => { renderer = create(<Probe />); });
	await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
	expect(read).toHaveBeenCalledTimes(2);
});

it("asks again after a missing route once the turn ends, so an updated daemon lists it", async () => {
	read.mockRejectedValueOnce(new ApiError(404, "Not found")).mockResolvedValue([earlier]);
	await act(async () => { renderer = create(<Probe />); });
	expect(shown()).toBe("- -");
	await act(async () => renderer.update(<Probe running={false} />));
	expect(read).toHaveBeenCalledTimes(2);
	expect(shown()).toBe("menu -");
});

it("waits out a lockout once, then reads again", async () => {
	read.mockRejectedValueOnce(new ApiError(429, "Locked out")).mockResolvedValue([earlier, step]);
	await act(async () => { renderer = create(<Probe />); });
	await act(async () => { await vi.advanceTimersByTimeAsync(59_000); });
	expect(read).toHaveBeenCalledTimes(1);
	await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
	expect(read).toHaveBeenCalledTimes(2);
	expect(shown()).toBe("menu pill");
});

it("keeps a newer read when an older one lands after it", async () => {
	let finishFirst: (entries: never[]) => void = () => {};
	read.mockResolvedValueOnce([earlier]);
	await act(async () => { renderer = create(<Probe running={false} />); });
	// The turn starts: its read stalls while the poll finds the turn's first step.
	read.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve as never; })).mockResolvedValue([earlier, step]);
	await act(async () => renderer.update(<Probe />));
	await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
	expect(shown()).toBe("menu pill");
	await act(async () => finishFirst([earlier] as never[]));
	expect(shown()).toBe("menu pill");
});

it("holds both readers after a refusal", async () => {
	read.mockResolvedValueOnce([earlier]);
	await act(async () => { renderer = create(<Probe running={false} />); });
	expect(shown()).toBe("menu -");
	read.mockRejectedValue(new ApiError(401, "Refused"));
	await act(async () => renderer.update(<Probe />));
	await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
	expect(read).toHaveBeenCalledTimes(2);
	// What the earlier read found is no longer offered.
	expect(shown()).toBe("- -");
});

import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, getComputerUseTimeline } from "./api";
import { useComputerUseActivity } from "./useComputerUseActivity";

vi.mock("./config", () => ({ machineIdentity: (config: { hostId: string }) => config.hostId }));
vi.mock("./api", () => ({ getComputerUseTimeline: vi.fn(), ApiError: class extends Error { constructor(readonly status: number, message: string) { super(message); } } }));

const config = { host: "lab", hostId: "one", httpPort: "3011", muxPort: "3011", password: "test" };
const read = vi.mocked(getComputerUseTimeline);
let renderer: ReactTestRenderer;
const turn = { id: "turn-1", state: "running" as const, requestedAt: "2026-12-17T12:00:00Z", startedAt: "2026-12-17T12:01:00Z" };
const step = { id: "step", tool: "click", at: "2026-12-17T12:01:10Z", ok: true, screenshots: [] };
function Chip({ visible = true, running = true, server = config, current = turn }) {
	return useComputerUseActivity(server, "worker", visible, running ? current : undefined) ? "Computer use" : null;
}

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

it("watches an active turn until the first call and never carries the chip to a different computer", async () => {
	await act(async () => { renderer = create(<Chip />); });
	expect(renderer.toJSON()).toBeNull();
	read.mockResolvedValueOnce([step]);
	await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
	expect(renderer.toJSON()).toBe("Computer use");
	await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
	expect(read).toHaveBeenCalledTimes(2);
	await act(async () => renderer.update(<Chip server={{ ...config, hostId: "two" }} />));
	expect(renderer.toJSON()).toBeNull();
});

it("skips hidden and idle chats", async () => {
	await act(async () => { renderer = create(<Chip visible={false} />); });
	expect(read).not.toHaveBeenCalled();
	await act(async () => renderer.update(<Chip running={false} />));
	await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
	expect(read).not.toHaveBeenCalled();
});

it("hides the pill when the turn ends and ignores prior calls even if the next turn was queued earlier", async () => {
	read.mockResolvedValue([step]);
	await act(async () => { renderer = create(<Chip />); });
	expect(renderer.toJSON()).toBe("Computer use");
	await act(async () => renderer.update(<Chip running={false} />));
	expect(renderer.toJSON()).toBeNull();
	await act(async () => renderer.update(<Chip current={{ ...turn, id: "turn-2", startedAt: "2026-12-17T12:02:00Z" }} />));
	expect(renderer.toJSON()).toBeNull();
});

it.each([401, 404, 429])("stops after a refusal or missing route (%i)", async (status) => {
	read.mockRejectedValueOnce(new ApiError(status, "Unavailable"));
	await act(async () => { renderer = create(<Chip />); });
	await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
	expect(read).toHaveBeenCalledTimes(1);
});

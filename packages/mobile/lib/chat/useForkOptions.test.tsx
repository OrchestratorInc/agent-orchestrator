import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";

const fixture = vi.hoisted(() => ({ getForkOptions: vi.fn() }));
vi.mock("./api", () => ({ getForkOptions: fixture.getForkOptions }));
import { useForkOptions } from "./useForkOptions";
import type { ForkOptions } from "./api";

const lan = { hostId: "a", host: "192.168.1.20", httpPort: "3011" } as ServerConfig;
let renderer: ReactTestRenderer | undefined;
let options: ForkOptions | null = null;
let cfg: ServerConfig | null = lan;
let turns = 3;
let session = "s1";
function Probe() { options = useForkOptions(cfg, session, turns, "completed"); return null; }

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	cfg = lan; turns = 3; session = "s1"; options = null;
	fixture.getForkOptions.mockReset().mockResolvedValue({ allowed: true });
});
afterEach(async () => {
	await act(async () => { renderer?.unmount(); }); renderer = undefined;
	vi.useRealTimers(); vi.unstubAllGlobals();
});

// Fork options were read again on every return to the app, one of the ~20
// reads that held up a chat on a slow link, although nothing had changed.
it("keeps the fork options through an app switch without reading them again", async () => {
	await act(async () => { renderer = create(<Probe />); });
	expect(options).toEqual({ allowed: true });
	expect(fixture.getForkOptions).toHaveBeenCalledTimes(1);
	cfg = null;
	await act(async () => { renderer!.update(<Probe />); });
	cfg = { ...lan };
	await act(async () => { renderer!.update(<Probe />); });
	expect(fixture.getForkOptions).toHaveBeenCalledTimes(1);
	expect(options).toEqual({ allowed: true });
});

it("reads them again when the conversation moves on, or once they are old", async () => {
	await act(async () => { renderer = create(<Probe />); });
	turns = 4;
	await act(async () => { renderer!.update(<Probe />); });
	expect(fixture.getForkOptions).toHaveBeenCalledTimes(2);
	cfg = null;
	await act(async () => { renderer!.update(<Probe />); });
	await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
	cfg = { ...lan };
	await act(async () => { renderer!.update(<Probe />); });
	expect(fixture.getForkOptions).toHaveBeenCalledTimes(3);
});

// The chat screen stays mounted while it moves between sessions: coming back
// to one shows its own options, not the last session's.
it("shows a session's own options when the screen comes back to it", async () => {
	fixture.getForkOptions.mockImplementation(async (_cfg: ServerConfig, id: string) => ({ allowed: id === "s1" }));
	await act(async () => { renderer = create(<Probe />); });
	session = "s2";
	await act(async () => { renderer!.update(<Probe />); });
	expect(options).toEqual({ allowed: false });
	session = "s1";
	await act(async () => { renderer!.update(<Probe />); });
	expect(options).toEqual({ allowed: true });
	expect(fixture.getForkOptions).toHaveBeenCalledTimes(2);
});

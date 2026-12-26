import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FOLD_LEAD_MS, SCREEN_SETTLE_MS, useHubScreen, type HubScreen } from "./useHubScreen";

const frame = (tag: number, body: unknown) => {
	const json = new TextEncoder().encode(JSON.stringify(body));
	const out = new Uint8Array(json.length + 1);
	out[0] = tag;
	out.set(json, 1);
	return out.buffer;
};
const config = (body: Record<string, unknown>) => frame(130, body);
// An iPhone Duo as the hub reports it: the cover display (screen 1) when closed, the inner (screen 3) open.
const cover = (hinge: number) => config({ width: 1086, height: 1580, orientation: "portrait", screenId: 1, supportsHingeAngle: true, hingeAngle: hinge });
const inner = (hinge: number) => config({ width: 1126, height: 1600, orientation: "landscape_left", screenId: 3, supportsHingeAngle: true, hingeAngle: hinge });

let renderer: ReactTestRenderer | undefined;
let hub: HubScreen;
const onFoldFailed = vi.fn();

function Harness({ deviceId }: { deviceId: string }) {
	hub = useHubScreen(deviceId, onFoldFailed);
	return null;
}

function mount(deviceId = "duo") {
	act(() => { renderer = create(<Harness deviceId={deviceId} />); });
}
const say = (data: ArrayBuffer) => act(() => hub.onMessage(data));
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); onFoldFailed.mockReset(); });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("hub screen", () => {
	it("shows the first screen at once and a new one only once it holds", () => {
		mount();
		say(config({ width: 1206, height: 2622, orientation: "portrait" }));
		expect(hub.screen?.orientation).toBe("portrait");
		expect(hub.changing).toBe(false);

		say(config({ width: 1206, height: 2622, orientation: "landscape_left" }));
		expect(hub.changing).toBe(true);
		expect(hub.screen?.orientation).toBe("portrait");
		wait(SCREEN_SETTLE_MS);
		expect(hub.screen?.orientation).toBe("landscape_left");
		expect(hub.changing).toBe(false);
	});

	it("never shows a screen the hub only passes through", () => {
		mount();
		say(config({ width: 1206, height: 2622, orientation: "portrait" }));
		say(config({ width: 1206, height: 2622, orientation: "landscape_left" }));
		wait(SCREEN_SETTLE_MS - 100);
		say(config({ width: 1206, height: 2622, orientation: "portrait" }));
		expect(hub.changing).toBe(false);
		wait(SCREEN_SETTLE_MS);
		expect(hub.screen?.orientation).toBe("portrait");
	});

	it("goes dark with a Duo's hinge and comes back with the display it lights", () => {
		mount();
		say(inner(180));
		expect(hub.screen?.screenId).toBe(3);
		// Folded: the hinge says so about a second before the hub lights the cover.
		say(inner(0));
		expect(hub.changing).toBe(true);
		expect(hub.screen?.hingeAngle).toBe(0);
		wait(1_000);
		expect(hub.changing).toBe(true);
		say(cover(0));
		wait(SCREEN_SETTLE_MS);
		expect(hub.screen?.screenId).toBe(1);
		expect(hub.changing).toBe(false);
		// Stays lit past the hinge's wait.
		wait(FOLD_LEAD_MS);
		expect(hub.changing).toBe(false);
	});

	it("stays dark when the hinge's display comes late, until it shows", () => {
		mount();
		say(inner(180));
		say(inner(0));
		wait(FOLD_LEAD_MS - 200);
		say(cover(0));
		wait(200);
		expect(hub.changing).toBe(true);
		expect(hub.screen?.screenId).toBe(3);
		wait(SCREEN_SETTLE_MS - 200);
		expect(hub.screen?.screenId).toBe(1);
		expect(hub.changing).toBe(false);
	});

	it("lights up again when the hinge's display never comes", () => {
		mount();
		say(cover(0));
		say(cover(180));
		expect(hub.changing).toBe(true);
		say(cover(180));
		expect(hub.changing).toBe(true);
		wait(FOLD_LEAD_MS);
		expect(hub.changing).toBe(false);
	});

	it("sends a fold, waits for its answer, and says when it failed", () => {
		mount();
		say(inner(180));
		const sent: ArrayBuffer[] = [];
		act(() => hub.fold("closed", (data) => sent.push(data)));
		expect(hub.folding).toBe("closed");
		const bytes = new Uint8Array(sent[0]);
		expect(bytes[0]).toBe(16);
		expect(JSON.parse(new TextDecoder().decode(bytes.subarray(1)))).toEqual({ requestId: 1, command: { control: "pose", value: "closed" } });

		say(frame(144, { requestId: 0, ok: false }));
		expect(hub.folding).toBe("closed");
		say(frame(144, { requestId: 1, ok: false, error: "no" }));
		expect(hub.folding).toBeUndefined();
		expect(onFoldFailed).toHaveBeenCalledTimes(1);

		act(() => hub.fold("open", () => {}));
		act(() => hub.onSocketClosed());
		expect(hub.folding).toBeUndefined();
	});

	it("forgets one device's screen when another is shown", () => {
		mount("duo");
		say(inner(0));
		say(cover(0));
		act(() => renderer!.update(<Harness deviceId="iphone" />));
		expect(hub.screen).toBeUndefined();
		expect(hub.changing).toBe(false);
		wait(FOLD_LEAD_MS);
		expect(hub.screen).toBeUndefined();
	});
});

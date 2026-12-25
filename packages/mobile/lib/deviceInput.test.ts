import { describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "./config";
import { clampPoint, creatableDevices, deviceAvccURL, deviceInputURL, deviceScreenshotRequest, missingPlatforms, deviceMjpegURL, deviceVideoURL, emptyFrameLayers, encodeButton, encodeTouch, frameFailed, frameLoaded, withFrame, phoneConnecting, phoneProblem } from "./deviceInput";

vi.mock("@react-native-async-storage/async-storage", () => ({
	default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
}));
vi.mock("expo-secure-store", () => ({
	getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn(),
}));

const cfg: ServerConfig = { host: "192.168.1.20", httpPort: "3011", muxPort: "14801", secure: false, password: "pw" };

const decode = (frame: ArrayBuffer | string | null) => {
	if (!(frame instanceof ArrayBuffer)) throw new Error("expected a binary frame");
	const bytes = new Uint8Array(frame);
	return { tag: bytes[0], payload: JSON.parse(new TextDecoder().decode(bytes.subarray(1))) };
};

describe("device input", () => {
	it("speaks the hub's iOS and Android input protocols", () => {
		expect(decode(encodeTouch("ios", "begin", 0.5, 0.25))).toEqual({ tag: 0x03, payload: { type: "begin", x: 0.5, y: 0.25 } });
		expect(decode(encodeButton("ios", "recents"))).toEqual({ tag: 0x04, payload: { button: "app_switcher" } });
		expect(encodeButton("ios", "back")).toBeNull();
		expect(JSON.parse(encodeTouch("android", "end", 0.1, 0.2) as string)).toEqual({ type: "touch", action: "up", x: 0.1, y: 0.2 });
		// The touch's own time rides along for the daemon to pace by.
		expect(decode(encodeTouch("ios", "move", 0.5, 0.25, 1234.5))).toEqual({ tag: 0x03, payload: { type: "move", x: 0.5, y: 0.25, t: 1234.5 } });
		expect(JSON.parse(encodeTouch("android", "move", 0.1, 0.2, 99) as string)).toEqual({ type: "touch", action: "move", x: 0.1, y: 0.2, t: 99 });
		expect(JSON.parse(encodeButton("android", "back") as string)).toEqual({ type: "back" });
	});

	it("clamps touch points to the screen", () => {
		expect(clampPoint(50, 100, 100, 200)).toEqual({ x: 0.5, y: 0.5 });
		expect(clampPoint(-5, 500, 100, 200)).toEqual({ x: 0, y: 1 });
		expect(clampPoint(1, 1, 0, 0)).toEqual({ x: 0, y: 0 });
	});

	it("reaches the session's device through the paired daemon with its credential", () => {
		expect(deviceInputURL(cfg, "ao-1", "ios", "UDID-1")).toBe("ws://192.168.1.20:3011/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/helper/ws?device=UDID-1&pace=1");
		expect(deviceInputURL(cfg, "ao-1", "android", "emulator-5554")).toBe("ws://192.168.1.20:3011/api/v1/sessions/ao-1/device/hub/vendor/serve-emu/ws?device=emulator-5554&video=0&pace=1");
		const request = deviceScreenshotRequest({ ...cfg, secure: true }, "ao-1");
		expect(request.url).toBe("https://192.168.1.20:3011/api/v1/sessions/ao-1/device/screenshot");
		expect(request.headers.Authorization).toBe("Bearer pw");
	});
});

describe("frame layers", () => {
	it("puts the first frame in the front layer", () => {
		const layers = withFrame(emptyFrameLayers, "a");
		expect(layers).toMatchObject({ uris: ["a", null], front: 0, decoded: [false, false] });
	});

	it("loads the next frame behind and only brings it forward once loaded", () => {
		let layers = withFrame(emptyFrameLayers, "a");
		layers = withFrame(layers, "b");
		expect(layers).toMatchObject({ uris: ["a", "b"], front: 0, decoded: [false, false] });
		layers = frameLoaded(layers, 1);
		expect(layers.front).toBe(1);
		layers = withFrame(layers, "c");
		expect(layers).toMatchObject({ uris: ["c", "b"], front: 1, decoded: [false, true] });
	});

	// With one frame waiting behind a decode, a decode that fails must free its
	// layer, or the device picture would freeze on A for good.
	it("a frame that fails to decode behind lets the newest frame through (A shown, B fails, C and D arrive)", () => {
		let layers = frameLoaded(withFrame(emptyFrameLayers, "a"), 0, "a");
		layers = withFrame(layers, "b");
		layers = withFrame(layers, "c");
		layers = withFrame(layers, "d");
		expect(layers.uris[layers.front]).toBe("a");
		layers = frameFailed(layers, 1, "b");
		expect(layers.uris[1]).toBe("d");
		layers = frameLoaded(layers, 1, "d");
		expect(layers.uris[layers.front]).toBe("d");
	});

	it("a frame already decoded in the back layer comes forward at once: no new load will come for it", () => {
		// A loads and shows, B loads and shows, then A arrives again (a still
		// page, or a stream flipping back): the back Image keeps its source, so
		// it fires no onLoad, and waiting for one would leave B up for good.
		let layers = frameLoaded(withFrame(emptyFrameLayers, "a"), 0);
		layers = frameLoaded(withFrame(layers, "b"), 1);
		layers = withFrame(layers, "a");
		expect(layers.uris[layers.front]).toBe("a");
	});

	it("a frame that is already in front drops an older frame still loading behind it (A shown, B loading, A again)", () => {
		let layers = withFrame(frameLoaded(withFrame(emptyFrameLayers, "a"), 0), "b");
		layers = withFrame(layers, "a");
		// B must not come forward over the newer A when its load finishes.
		expect(frameLoaded(layers, 1).uris[frameLoaded(layers, 1).front]).toBe("a");
	});

	it("a frame still loading in the back layer waits for its load", () => {
		const layers = withFrame(frameLoaded(withFrame(emptyFrameLayers, "a"), 0), "b");
		expect(withFrame(layers, "b").front).toBe(0);
	});

	it("ignores a frame that is already showing or loading, and a load of an empty layer", () => {
		const layers = withFrame(withFrame(emptyFrameLayers, "a"), "b");
		expect(withFrame(layers, "b")).toBe(layers);
		const shown = frameLoaded(withFrame(emptyFrameLayers, "a"), 0);
		expect(withFrame(shown, "a")).toBe(shown);
		expect(frameLoaded(withFrame(emptyFrameLayers, "a"), 1).front).toBe(0);
	});
});

describe("device video url", () => {
	it("points at the simulator's MJPEG stream through the daemon", () => {
		expect(deviceMjpegURL(cfg, "ao-1", "UDID-1")).toBe("http://192.168.1.20:3011/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/helper/UDID-1/stream.mjpeg?repeat=0");
		expect(deviceAvccURL(cfg, "ao-1", "UDID-1")).toBe("http://192.168.1.20:3011/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/helper/UDID-1/stream.avcc");
	});

	it("asks the daemon for the emulator's framed H.264 stream", () => {
		expect(deviceVideoURL(cfg, "ao-1", "emulator-5554")).toBe("ws://192.168.1.20:3011/api/v1/sessions/ao-1/device/hub/vendor/serve-emu/ws?device=emulator-5554&frame-meta=1");
	});
});

describe("a session with a device of each platform", () => {
	it("names the platform on every stream route, and only then", () => {
		expect(deviceInputURL(cfg, "ao-1", "ios", "UDID-1", true)).toBe("ws://192.168.1.20:3011/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/helper/ws?device=UDID-1&pace=1&platform=ios");
		expect(deviceInputURL(cfg, "ao-1", "android", "emulator-5554", true)).toBe("ws://192.168.1.20:3011/api/v1/sessions/ao-1/device/hub/vendor/serve-emu/ws?device=emulator-5554&video=0&pace=1&platform=android");
		expect(deviceMjpegURL(cfg, "ao-1", "UDID-1", true)).toBe("http://192.168.1.20:3011/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/helper/UDID-1/stream.mjpeg?repeat=0&platform=ios");
		expect(deviceAvccURL(cfg, "ao-1", "UDID-1", true)).toBe("http://192.168.1.20:3011/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/helper/UDID-1/stream.avcc?platform=ios");
		expect(deviceVideoURL(cfg, "ao-1", "emulator-5554", true)).toBe("ws://192.168.1.20:3011/api/v1/sessions/ao-1/device/hub/vendor/serve-emu/ws?device=emulator-5554&frame-meta=1&platform=android");
		expect(deviceScreenshotRequest(cfg, "ao-1", "android").url).toBe("http://192.168.1.20:3011/api/v1/sessions/ao-1/device/screenshot?platform=android");
	});
});

describe("missingPlatforms", () => {
	it("says what each platform this machine cannot run is missing, one line each", () => {
		expect(missingPlatforms([
			{ platform: "ios", available: false, reason: "Install Xcode." },
			{ platform: "android", available: false, reason: "Install the Android SDK." },
		])).toBe("iOS: Install Xcode.\nAndroid: Install the Android SDK.");
	});

	it("is empty when both run, and names only the missing one otherwise", () => {
		expect(missingPlatforms([{ platform: "ios", available: true }, { platform: "android", available: true }])).toBe("");
		expect(missingPlatforms([{ platform: "ios", available: true }, { platform: "android", available: false }])).toBe("Android: Not available.");
	});
});

describe("creatableDevices", () => {
	const both = [{ platform: "ios", canCreate: true }, { platform: "android", canCreate: true }] as const;

	it("offers only what the daemon says it can make", () => {
		expect(creatableDevices({ platforms: both, devices: [] }, "s1").map((device) => device.name)).toEqual(["iPhone simulator", "Android emulator"]);
		expect(creatableDevices({ platforms: [{ platform: "ios" }, both[1]!], devices: [] }, "s1").map((device) => device.platform)).toEqual(["android"]);
	});

	it("offers nothing on a daemon from before it could, which would open any free device instead", () => {
		expect(creatableDevices({ platforms: [{ platform: "ios" }, { platform: "android" }], devices: [] }, "s1")).toEqual([]);
	});

	it("offers no second one while the session's own is listed", () => {
		expect(creatableDevices({ platforms: both, devices: [{ platform: "ios", madeFor: "s1" }, { platform: "android", madeFor: "s2" }, { platform: "android" }] }, "s1").map((device) => device.platform)).toEqual(["android"]);
	});
});

describe("phoneProblem", () => {
	it("says nothing for a simulator, an emulator or a ready phone", () => {
		expect(phoneProblem({ booted: false })).toBeUndefined();
		expect(phoneProblem({ booted: true, physical: true })).toBeUndefined();
	});

	it("says what to do on a phone that cannot be used yet", () => {
		expect(phoneProblem({ booted: false, physical: true, problem: "unauthorized" })?.short).toBe("Allow USB debugging");
		expect(phoneProblem({ booted: false, physical: true, problem: "offline" })?.full).toMatch(/plug it back in/);
		expect(phoneProblem({ booted: false, physical: true, problem: "disconnected" })?.short).toBe("Not connected");
		expect(phoneProblem({ booted: false, physical: true, problem: "no_permission" })?.full).toMatch(/udev rule/);
	});

	it("takes a held phone the daemon has no word on yet as connecting, not unplugged", () => {
		expect(phoneProblem({ booted: false, physical: true })).toBeUndefined();
		expect(phoneConnecting({ booted: false, physical: true })).toBe(true);
		expect(phoneConnecting({ booted: false, physical: true, problem: "disconnected" })).toBe(false);
		expect(phoneConnecting({ booted: true, physical: true })).toBe(false);
		expect(phoneConnecting({ booted: false })).toBe(false);
	});
});

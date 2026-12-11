import { encodeButton as encodeButtonFrame, encodeTouch as encodeTouchFrame, type DeviceButton, type DevicePlatform, type TouchPhase } from "../../shared/devices/device-input";
import { AoError } from "../../shared/telemetry/ao-error";
import { authHeaders, httpBase, type ServerConfig } from "./config";
import { request } from "./request";

/** One frame of the device screen; a stalled one gives way to the next. */
const DEVICE_FRAME_TIMEOUT_MS = 10_000;

// Input frames for the device hub's stream sockets: the same encoder as the
// desktop Device tab (packages/shared), handed to React Native's WebSocket as
// an ArrayBuffer.

export { clampPoint, type DeviceButton, type DevicePlatform, type TouchPhase } from "../../shared/devices/device-input";

const asBuffer = <T>(frame: Uint8Array<ArrayBuffer> | T): ArrayBuffer | T => (frame instanceof Uint8Array ? frame.buffer : frame);

/** See the shared encodeTouch; `t` is the touch's own timestamp (ms). */
export function encodeTouch(platform: DevicePlatform, phase: TouchPhase, x: number, y: number, t?: number): ArrayBuffer | string {
	return asBuffer(encodeTouchFrame(platform, phase, x, y, t));
}

/** Encodes a hardware button, or null when the platform has none. */
export function encodeButton(platform: DevicePlatform, button: DeviceButton): ArrayBuffer | string | null {
	return asBuffer(encodeButtonFrame(platform, button));
}

/**
 * `&platform=…` for a session holding a device of each platform, which the
 * daemon needs to tell them apart; nothing otherwise, so a daemon from before
 * two devices per session gets the URLs it knows.
 */
function platformParam(platform?: DevicePlatform): string {
	return platform ? `&platform=${platform}` : "";
}

/** The daemon's screenshot route for the session's device, and the headers it needs. */
export function deviceScreenshotRequest(cfg: ServerConfig, sessionId: string, platform?: DevicePlatform) {
	return {
		url: `${httpBase(cfg)}/api/v1/sessions/${encodeURIComponent(sessionId)}/device/screenshot${platform ? `?platform=${platform}` : ""}`,
		headers: authHeaders(cfg),
	};
}

/**
 * One frame of the session's device as a data URI. The phone fetches frames
 * itself rather than handing the URL and credentials to <Image>: the app's
 * fetch is the path every other authenticated request takes, and <Image>
 * with custom headers never issued a request on Android.
 */
export async function fetchDeviceFrame(cfg: ServerConfig, sessionId: string, signal?: AbortSignal, platform?: DevicePlatform): Promise<string> {
	const frame = deviceScreenshotRequest(cfg, sessionId, platform);
	const blob = await request(frame.url, { headers: frame.headers, signal, timeoutMs: DEVICE_FRAME_TIMEOUT_MS }, async (res) => {
		if (!res.ok) throw new AoError("DEVICE_FRAME_FETCH_FAILED", `device frame ${res.status}`);
		return res.blob();
	});
	return await new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onloadend = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new AoError("DEVICE_FRAME_UNREADABLE", "device frame unreadable")));
		reader.onerror = () => reject(reader.error ?? new AoError("DEVICE_FRAME_UNREADABLE", "device frame unreadable"));
		reader.readAsDataURL(blob);
	});
}

/**
 * The device hub's input socket for the leased device, through the daemon.
 * `named` adds the platform to the URL (see platformParam).
 */
export function deviceInputURL(cfg: ServerConfig, sessionId: string, platform: DevicePlatform, deviceId: string, named = false): string {
	const hub = `${httpBase(cfg).replace(/^http/, "ws")}/api/v1/sessions/${encodeURIComponent(sessionId)}/device/hub`;
	const device = encodeURIComponent(deviceId);
	// Android's socket also carries video unless it is told not to; this one is
	// for touches only. pace=1 asks the daemon to replay touches at the spacing
	// they were made (see encodeTouch).
	const p = platformParam(named ? platform : undefined);
	return platform === "ios" ? `${hub}/vendor/serve-sim/helper/ws?device=${device}&pace=1${p}` : `${hub}/vendor/serve-emu/ws?device=${device}&video=0&pace=1${p}`;
}

/** The daemon's WebSocket for an Android emulator's H.264 video (frames behind the hub's SEMU header). */
export function deviceVideoURL(cfg: ServerConfig, sessionId: string, deviceId: string, named = false): string {
	const hub = `${httpBase(cfg).replace(/^http/, "ws")}/api/v1/sessions/${encodeURIComponent(sessionId)}/device/hub`;
	return `${hub}/vendor/serve-emu/ws?device=${encodeURIComponent(deviceId)}&frame-meta=1${platformParam(named ? "android" : undefined)}`;
}

/**
 * The daemon's route for an iOS Simulator's H.264 stream (length-prefixed
 * packets over HTTP): a scrolling simulator in ~5 Mbit/s where MJPEG takes ~112.
 */
export function deviceAvccURL(cfg: ServerConfig, sessionId: string, deviceId: string, named = false): string {
	return `${httpBase(cfg)}/api/v1/sessions/${encodeURIComponent(sessionId)}/device/hub/vendor/serve-sim/helper/${encodeURIComponent(deviceId)}/stream.avcc${named ? "?platform=ios" : ""}`;
}

/**
 * The daemon's route for an iOS Simulator's MJPEG stream (multipart JPEG frames
 * over HTTP). repeat=0 turns off the repeated frame the daemon adds for browsers.
 */
export function deviceMjpegURL(cfg: ServerConfig, sessionId: string, deviceId: string, named = false): string {
	return `${httpBase(cfg)}/api/v1/sessions/${encodeURIComponent(sessionId)}/device/hub/vendor/serve-sim/helper/${encodeURIComponent(deviceId)}/stream.mjpeg?repeat=0${platformParam(named ? "ios" : undefined)}`;
}

/** Headers for the device sockets: the loopback Origin the daemon's CORS guard accepts, and the pairing credential. */
export function deviceSocketHeaders(cfg: ServerConfig): Record<string, string> {
	return { Origin: "http://localhost", ...authHeaders(cfg) };
}

/**
 * Opens the input socket. React Native's WebSocket sets Origin to the daemon's
 * address, which the daemon's CORS guard refuses; pin the loopback Origin the
 * mux uses, with the pairing credential.
 */
export function openDeviceInput(cfg: ServerConfig, url: string): WebSocket {
	const NativeSocket = WebSocket as unknown as {
		new (url: string, protocols?: string | string[], options?: { headers?: Record<string, string> }): WebSocket;
	};
	const socket = new NativeSocket(url, undefined, { headers: deviceSocketHeaders(cfg) });
	socket.binaryType = "arraybuffer";
	return socket;
}

export { emptyFrameLayers, frameFailed, frameLoaded, withFrame, type FrameLayers } from "./frameLayers";

/**
 * What to do so a connected phone can be used, when it cannot be yet: a
 * short form for a list row and the full one for its screen. A held phone that
 * is off without a reason is no longer connected.
 */
/**
 * A held phone the daemon has no word on yet (it just started and has not
 * listed devices): it is being connected to. The daemon says a phone is
 * unplugged once it knows.
 */
export function phoneConnecting(device: { physical?: boolean; booted: boolean; problem?: string }): boolean {
	return device.physical === true && !device.booted && !device.problem;
}

export function phoneProblem(device: { physical?: boolean; booted: boolean; problem?: "unauthorized" | "offline" | "disconnected" | "no_permission" }): { short: string; full: string } | undefined {
	if (!device.physical) return undefined;
	switch (device.problem) {
		case "unauthorized":
			return { short: "Allow USB debugging", full: "Allow USB debugging on the phone" };
		case "offline":
			return { short: "Not responding", full: "Not responding. Unplug it and plug it back in." };
		case "disconnected":
			return { short: "Not connected", full: "Not connected. Plug it in to continue." };
		case "no_permission":
			return { short: "No USB permission", full: "Linux can't open it. Add a udev rule, then plug it in again." };
		default:
			return undefined;
	}
}

/**
 * Whether the machine can open any device: a platform it runs, or Android
 * phones over adb without the emulator tools (phones).
 */
export function canOpenDevices(platforms: readonly { available: boolean; phones?: boolean }[]): boolean {
	return platforms.some((platform) => platform.available || platform.phones === true);
}

/**
 * Whether only connected phones can open: no platform runs virtual devices.
 */
export function phonesOnly(platforms: readonly { available: boolean; phones?: boolean }[]): boolean {
	return !platforms.some((platform) => platform.available) && platforms.some((platform) => platform.phones === true);
}

/**
 * Why this machine cannot run each platform it cannot run (Xcode, the Android
 * SDK, Node missing), one line each as the daemon words it; empty when both run.
 */
export function missingPlatforms(platforms: readonly { platform: "ios" | "android"; available: boolean; reason?: string }[]): string {
	return platforms
		.filter((platform) => !platform.available)
		.map((platform) => `${platform.platform === "ios" ? "iOS" : "Android"}: ${platform.reason ?? "Not available."}`)
		.join("\n");
}

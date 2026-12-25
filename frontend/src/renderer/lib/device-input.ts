// Input frames for the device hub's stream sockets live in packages/shared,
// so the desktop and the phone cannot drift apart.

import type { DevicePlatform } from "../../../../packages/shared/devices/device-input";

export { encodeButton, encodeTouch, normalizedPoint, type DeviceButton, type DevicePlatform, type TouchPhase } from "../../../../packages/shared/devices/device-input";

/** Where the daemon forwards a session's device hub routes. */
export function deviceHubUrl(apiBaseUrl: string, sessionId: string) {
	return `${apiBaseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/device/hub`;
}

/** The stream and input routes the daemon forwards for a leased device. */
export function deviceStreamRoutes(apiBaseUrl: string, sessionId: string, platform: DevicePlatform, deviceId: string) {
	const hub = deviceHubUrl(apiBaseUrl, sessionId);
	const ws = hub.replace(/^http/, "ws");
	const device = encodeURIComponent(deviceId);
	// Each route names the platform: a session may hold a device of each, and
	// the daemon routes a request without one to the most recently opened.
	const p = `platform=${platform}`;
	// iOS: the MJPEG stream without the daemon's repeated frame (the canvas paints
	// every part). Android: the H.264 socket, with screenshots where WebCodecs is
	// missing.
	return platform === "ios"
		? { frames: `${hub}/vendor/serve-sim/helper/${device}/stream.mjpeg?repeat=0&${p}`, video: null, input: `${ws}/vendor/serve-sim/helper/ws?device=${device}&${p}` }
		: { frames: `${apiBaseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/device/screenshot?${p}`, video: `${ws}/vendor/serve-emu/ws?device=${device}&frame-meta=1&${p}`, input: `${ws}/vendor/serve-emu/ws?device=${device}&video=0&${p}` };
}

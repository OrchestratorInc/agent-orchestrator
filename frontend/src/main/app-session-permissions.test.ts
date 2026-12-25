// @vitest-environment node
import { describe, expect, it } from "vitest";
import { appSessionPermissionAllowed, installAppSessionPermissions, type AppSessionPermissionRequest } from "./app-session-permissions";

const PACKAGED = { origin: "app://renderer", page: "app://renderer/index.html" };
const DEV = { origin: "http://localhost:5173", page: "http://localhost:5173/projects/demo" };
const BUILDS = [PACKAGED, DEV];
const OTHER_PAGES = [
	"https://example.com/",
	"http://127.0.0.1:4173/render/page",
	"http://localhost:5174/",
	"https://localhost:5173/",
	"app://renderer.example/index.html",
	"ao-artifact-preview://snapshots/1.png",
	"blob:app://renderer/6f1c2d",
	"data:text/html,page",
	"about:srcdoc",
	"null",
	"",
	undefined,
];
const FRAME_PAGES = ["https://abc123.share.example/page", "http://127.0.0.1:4173/render/page", "about:srcdoc", ""];
const UNUSED = [
	"clipboard-read", "notifications", "geolocation", "midi", "midiSysex", "hid", "serial", "usb", "display-capture", "fileSystem",
	"openExternal", "automatic-fullscreen", "keyboardLock", "speaker-selection", "window-management", "idle-detection", "storage-access",
	"mediaKeySystem", "unknown",
];

function page(permission: string, requester: string | undefined, mediaTypes: readonly string[] = []): AppSessionPermissionRequest {
	return { permission, requester, isMainFrame: true, embedder: requester, mediaTypes };
}

function frame(permission: string, requester: string | undefined, embedder: string | undefined, mediaTypes: readonly string[] = []): AppSessionPermissionRequest {
	return { permission, requester, isMainFrame: false, embedder, mediaTypes };
}

describe.each(BUILDS)("appSessionPermissionAllowed for $origin", (app) => {
	it.each(["clipboard-sanitized-write", "fullscreen", "pointerLock"])("lets the app's page use %s", (permission) => {
		expect(appSessionPermissionAllowed(page(permission, app.page), app.origin)).toBe(true);
		expect(appSessionPermissionAllowed(page(permission, `${app.origin}/`), app.origin)).toBe(true);
	});

	it("lets the app's page use the microphone and no other media", () => {
		expect(appSessionPermissionAllowed(page("media", app.page, ["audio"]), app.origin)).toBe(true);
		for (const mediaTypes of [["video"], ["audio", "video"], ["unknown"], []]) {
			expect(appSessionPermissionAllowed(page("media", app.page, mediaTypes), app.origin)).toBe(false);
		}
	});

	it.each(UNUSED)("refuses the app's page %s", (permission) => {
		expect(appSessionPermissionAllowed(page(permission, app.page), app.origin)).toBe(false);
	});

	it("lets the app's developer tools copy, and nothing else", () => {
		const devtools = "devtools://devtools/bundled/devtools_app.html";
		expect(appSessionPermissionAllowed(page("clipboard-sanitized-write", devtools), app.origin)).toBe(true);
		for (const permission of ["fullscreen", "pointerLock", ...UNUSED]) {
			expect(appSessionPermissionAllowed(page(permission, devtools), app.origin)).toBe(false);
		}
		expect(appSessionPermissionAllowed(page("media", devtools, ["audio"]), app.origin)).toBe(false);
		expect(appSessionPermissionAllowed(frame("clipboard-sanitized-write", app.page, devtools), app.origin)).toBe(false);
	});

	it.each(OTHER_PAGES)("refuses every permission to the page %j", (other) => {
		for (const permission of ["clipboard-sanitized-write", "fullscreen", "pointerLock", "geolocation"]) {
			expect(appSessionPermissionAllowed(page(permission, other), app.origin)).toBe(false);
		}
		expect(appSessionPermissionAllowed(page("media", other, ["audio"]), app.origin)).toBe(false);
	});

	it.each(FRAME_PAGES)("lets the frame %j in the app's page copy and go fullscreen, and nothing else", (requester) => {
		expect(appSessionPermissionAllowed(frame("clipboard-sanitized-write", requester, app.page), app.origin)).toBe(true);
		expect(appSessionPermissionAllowed(frame("fullscreen", requester, `${app.origin}/`), app.origin)).toBe(true);
		for (const permission of ["pointerLock", ...UNUSED]) {
			expect(appSessionPermissionAllowed(frame(permission, requester, app.page), app.origin)).toBe(false);
		}
		expect(appSessionPermissionAllowed(frame("media", requester, app.page, ["audio"]), app.origin)).toBe(false);
	});

	it("refuses the microphone to a frame of the app's own origin", () => {
		expect(appSessionPermissionAllowed(frame("media", app.page, app.page, ["audio"]), app.origin)).toBe(false);
	});

	it.each(OTHER_PAGES)("refuses every permission to a frame in the page %j", (embedder) => {
		for (const permission of ["clipboard-sanitized-write", "fullscreen"]) {
			expect(appSessionPermissionAllowed(frame(permission, "http://127.0.0.1:4173/render/page", embedder), app.origin)).toBe(false);
			expect(appSessionPermissionAllowed(frame(permission, app.page, embedder), app.origin)).toBe(false);
		}
	});
});

describe.each(BUILDS)("installAppSessionPermissions for $origin", (app) => {
	type Check = (contents: unknown, permission: string, requestingOrigin: string, details: Record<string, unknown>) => boolean;
	type Request = (contents: unknown, permission: string, callback: (granted: boolean) => void, details: Record<string, unknown>) => void;
	let check: Check = () => true;
	let request: Request = (_contents, _permission, callback) => callback(true);
	installAppSessionPermissions({
		setPermissionCheckHandler: (handler: unknown) => { check = handler as Check; },
		setPermissionRequestHandler: (handler: unknown) => { request = handler as Request; },
	} as never, app.origin);
	const shell = { getURL: () => app.page };
	const requested = (contents: { getURL: () => string }, permission: string, details: Record<string, unknown>): boolean => {
		let granted: boolean | undefined;
		request(contents, permission, (answer) => { granted = answer; }, details);
		if (granted === undefined) throw new Error("the request was not answered");
		return granted;
	};

	it.each([shell, null])("answers a check from the app's page for the web contents %j", (contents) => {
		const details = { requestingUrl: app.page, isMainFrame: true, embeddingOrigin: `${app.origin}/` };
		expect(check(contents, "clipboard-sanitized-write", `${app.origin}/`, details)).toBe(true);
		expect(check(contents, "media", `${app.origin}/`, { ...details, mediaType: "audio" })).toBe(true);
		expect(check(contents, "media", `${app.origin}/`, { ...details, mediaType: "video" })).toBe(false);
		expect(check(contents, "media", `${app.origin}/`, details)).toBe(false);
		for (const permission of UNUSED) expect(check(contents, permission, `${app.origin}/`, details)).toBe(false);
	});

	it.each([shell, null])("answers a check from another origin for the web contents %j", (contents) => {
		for (const origin of ["https://example.com/", "http://127.0.0.1:4173/", ""]) {
			const top = { requestingUrl: origin || undefined, isMainFrame: true, embeddingOrigin: origin || undefined };
			const worker = { isMainFrame: false, embeddingOrigin: origin || undefined };
			const framed = { requestingUrl: "http://127.0.0.1:4173/render/page", isMainFrame: false, embeddingOrigin: `${app.origin}/` };
			for (const permission of ["clipboard-sanitized-write", "fullscreen", "pointerLock", "geolocation", "midi", "hid", "background-sync"]) {
				expect(check(contents, permission, origin, top)).toBe(false);
				expect(check(contents, permission, origin, worker)).toBe(false);
			}
			expect(check(contents, "media", origin, { ...top, mediaType: "audio" })).toBe(false);
			expect(check(contents, "media", origin, { ...framed, mediaType: "audio" })).toBe(false);
			expect(check(contents, "notifications", origin, framed)).toBe(false);
			expect(check(contents, "clipboard-sanitized-write", origin, framed)).toBe(true);
		}
	});

	it("answers a request from the app's page", () => {
		const details = { requestingUrl: app.page, isMainFrame: true };
		for (const permission of ["clipboard-sanitized-write", "fullscreen", "pointerLock"]) expect(requested(shell, permission, details)).toBe(true);
		expect(requested(shell, "media", { ...details, mediaTypes: ["audio"], securityOrigin: `${app.origin}/` })).toBe(true);
		expect(requested(shell, "media", { ...details, mediaTypes: ["video"] })).toBe(false);
		expect(requested(shell, "media", { ...details, mediaTypes: ["audio", "video"] })).toBe(false);
		expect(requested(shell, "media", details)).toBe(false);
		expect(requested(shell, "openExternal", { ...details, externalURL: "mailto:someone@example.com" })).toBe(false);
		for (const permission of UNUSED) expect(requested(shell, permission, details)).toBe(false);
	});

	it("answers a request from a frame by the page that embeds it", () => {
		const details = { requestingUrl: "https://abc123.share.example/page", isMainFrame: false };
		for (const permission of ["clipboard-sanitized-write", "fullscreen"]) {
			expect(requested(shell, permission, details)).toBe(true);
			expect(requested({ getURL: () => "https://example.com/" }, permission, details)).toBe(false);
			expect(requested({ getURL: () => "data:text/html,page" }, permission, details)).toBe(false);
		}
		expect(requested(shell, "notifications", details)).toBe(false);
		expect(requested(shell, "media", { ...details, mediaTypes: ["audio"] })).toBe(false);
		expect(requested(shell, "fileSystem", { ...details, filePath: "/tmp/file", fileAccessType: "readable" })).toBe(false);
	});

	it("refuses a request from a page that is not the app's", () => {
		for (const url of ["https://example.com/", "http://127.0.0.1:4173/", "data:text/html,page", ""]) {
			const details = { requestingUrl: url, isMainFrame: true };
			for (const permission of ["clipboard-sanitized-write", "fullscreen", "pointerLock", "geolocation"]) {
				expect(requested({ getURL: () => url }, permission, details)).toBe(false);
			}
			expect(requested({ getURL: () => url }, "media", { ...details, mediaTypes: ["audio"] })).toBe(false);
		}
	});
});

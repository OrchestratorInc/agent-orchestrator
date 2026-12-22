import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Session, WebContents } from "electron";
import { isAgentPageUrl, isOwnPageRequest } from "../shared/agent-page-url";

export function privateDirectory(dir: string) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))) throw new Error("A private local profile directory is required.");
	return realpathSync(dir);
}

function canonicalPath(dir: string) {
	let ancestor = dir;
	while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
		const parent = path.dirname(ancestor);
		if (ancestor === parent) throw new Error("Missing profile root.");
		ancestor = parent;
	}
	return path.join(realpathSync(ancestor), path.relative(ancestor, dir));
}

function comparable(dir: string) {
	return process.platform === "darwin" || process.platform === "win32" ? dir.normalize("NFC").toLowerCase() : dir;
}

export function desktopProfile(override?: string, home = homedir()) {
	const root = path.join(home, ".ao");
	if (override && (!path.isAbsolute(override) || /^[\\/]{2}/.test(override))) throw new Error("Choose a local, absolute profile directory.");
	const target = path.resolve(override || path.join(root, "local"));
	const legacyRoot = canonicalPath(root);
	function guard(dir: string, home: string, root: string) {
		const key = comparable(dir);
		const reserved = comparable(root);
		if (key === comparable(home) || key === comparable(path.dirname(dir)) || key === reserved ||
			(key.startsWith(reserved + path.sep) && key !== path.join(reserved, "local"))) {
			throw new Error("Choose a dedicated local profile directory.");
		}
	}
	guard(target, home, root);
	const canonical = canonicalPath(target);
	guard(canonical, canonicalPath(home), legacyRoot);
	for (const reserved of ["data", "electron"]) {
		const old = comparable(canonicalPath(path.join(legacyRoot, reserved)));
		const key = comparable(canonical);
		if (key === old || key.startsWith(old + path.sep)) throw new Error("Select a separate local profile.");
	}
	const base = privateDirectory(target);
	if (comparable(base) !== comparable(canonical)) throw new Error("Profile directory changed during startup.");
	const profile = privateDirectory(path.join(base, "electron"));
	const cache = path.join(profile, "sentry");
	if (lstatSync(cache, { throwIfNoEntry: false })?.isDirectory()) {
		const queue = path.join(cache, "queue");
		if (lstatSync(queue, { throwIfNoEntry: false })?.isDirectory()) rmSync(queue, { recursive: true });
	}
	return { base, profile };
}

type Endpoint = { pid: number; port: number; localToken: string };
const tokenHeader = "X-AO-Local-Token";
const alias = /^ao-(?:events|media|(?:inline|preview)-artifact\.[\w-]+)\.localhost$/;

export function readEndpoint(filename: string): Endpoint | undefined {
	try {
		const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const file = fstatSync(fd);
			if (!file.isFile() || file.nlink !== 1 || file.size > 8192 || (process.getuid && (file.uid !== process.getuid() || file.mode & 0o077))) return;
			const value = JSON.parse(readFileSync(fd, "utf8"));
			if (!Number.isInteger(value.pid) || value.pid <= 0 || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 ||
				typeof value.localToken !== "string" || !/^[a-f0-9]{64}$/.test(value.localToken)) return;
			process.kill(value.pid, 0);
			return { pid: value.pid, port: value.port, localToken: value.localToken };
		} finally { closeSync(fd); }
	} catch { return; }
}

export function daemonDestination(raw: string, port: number, frame = false): boolean {
	try {
		const url = new URL(raw);
		if (url.username || url.password || (url.protocol !== "ws:" && url.protocol !== "http:") || Number(url.port) !== port) return false;
		if (url.hostname !== "127.0.0.1" && !alias.test(url.hostname)) return false;
		if (frame) return url.protocol === "http:" && (isAgentPageUrl(url) || url.hostname.startsWith("ao-preview-artifact."));
		return true;
	} catch { return false; }
}

export function daemonClient(filename: string): typeof fetch {
	return async (input, init) => {
		const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const endpoint = readEndpoint(filename);
		if (!endpoint || !daemonDestination(raw, endpoint.port) || new URL(raw).hostname !== "127.0.0.1") throw new Error("Invalid local daemon destination.");
		const headers = new Headers(init?.headers);
		headers.set(tokenHeader, endpoint.localToken);
		return fetch(input, { ...init, headers, redirect: "error" });
	};
}

export function previewOrigin(raw: string, daemonPort: number | undefined) {
	try {
		const url = new URL(raw);
		if (url.username || url.password || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return undefined;
		if (url.protocol === "ws:") url.protocol = "http:";
		if (url.protocol === "wss:") url.protocol = "https:";
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		if (!url.port || Number(url.port) === daemonPort) return undefined;
		return url.origin;
	} catch { return undefined; }
}

export function permittedPageRequest(request: string, page: string): boolean {
	try {
		const url = new URL(request);
		const document = new URL(page);
		if (isAgentPageUrl(document)) return isOwnPageRequest(document, url);
		return document.hostname.startsWith("ao-preview-artifact.") && url.origin === document.origin;
	} catch {
		return false;
	}
}

export function restrictPartition(target: Session, shell: boolean, filename: string, trusted: (contents: WebContents) => boolean) {
	target.setPermissionCheckHandler(() => false);
	target.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
	target.setDevicePermissionHandler(() => false);
	void target.setProxy({ mode: "direct" });
	if (!shell) {
		const origins = new WeakMap<WebContents, string>();
		target.webRequest.onBeforeRequest((details, respond) => {
			const contents = details.webContents;
			if (!contents || contents.isDestroyed()) return respond({ cancel: true });
			const raw = details.url;
			if (raw === "about:blank" || raw.startsWith("data:") || raw.startsWith("blob:")) return respond({});
			const origin = previewOrigin(raw, readEndpoint(filename)?.port);
			if (!origin) return respond({ cancel: true });
			if (details.resourceType === "mainFrame") origins.set(contents, origin);
			respond({ cancel: origins.get(contents) !== origin });
		});
		return;
	}
	target.webRequest.onBeforeRequest((details, respond) => {
		const raw = details.url;
		if (/^(?:app:\/\/renderer\/|ao-local-file:|ao-artifact-preview:|blob:|data:|about:blank)/.test(raw)) return respond({});
		const contents = details.webContents;
		const endpoint = readEndpoint(filename);
		if (!contents || !trusted(contents) || !endpoint) return respond({ cancel: true });
		const frame = details.resourceType === "subFrame" || !!details.frame?.parent;
		if (details.frame?.parent && details.resourceType !== "subFrame" && !permittedPageRequest(raw, details.frame.url)) {
			return respond({ cancel: true });
		}
		respond({ cancel: !daemonDestination(raw, endpoint.port, frame) });
	});
	target.webRequest.onBeforeSendHeaders((details, respond) => {
		const headers = details.requestHeaders;
		for (const key of Object.keys(headers)) if (key.toLowerCase() === tokenHeader.toLowerCase()) delete headers[key];
		const endpoint = readEndpoint(filename);
		if (!details.webContents || !trusted(details.webContents) || !endpoint || !daemonDestination(details.url, endpoint.port, details.resourceType === "subFrame" || !!details.frame?.parent)) {
			return respond({ cancel: /^(?:https?|wss?):/.test(details.url) });
		}
		headers[tokenHeader] = endpoint.localToken;
		respond({ requestHeaders: headers });
	});
}

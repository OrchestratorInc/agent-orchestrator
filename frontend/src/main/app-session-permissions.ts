import type { Session } from "electron";

const APP_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen", "pointerLock"]);
// A frame also needs these in its allow attribute.
const FRAME_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen"]);
const DEVTOOLS_ORIGIN = "devtools://devtools";

export type AppSessionPermissionRequest = {
	permission: string;
	requester: string | undefined;
	isMainFrame: boolean;
	embedder: string | undefined;
	mediaTypes: readonly string[];
};

function originOf(url: string | undefined): string | null {
	if (!url) return null;
	try {
		const parsed = new URL(url);
		return parsed.host ? `${parsed.protocol}//${parsed.host}` : null;
	} catch {
		return null;
	}
}

export function appSessionPermissionAllowed(request: AppSessionPermissionRequest, appOrigin: string): boolean {
	if (!request.isMainFrame) return originOf(request.embedder) === appOrigin && FRAME_PERMISSIONS.has(request.permission);
	const requester = originOf(request.requester);
	if (requester === DEVTOOLS_ORIGIN) return request.permission === "clipboard-sanitized-write";
	if (requester !== appOrigin) return false;
	if (request.permission === "media") return request.mediaTypes.length > 0 && request.mediaTypes.every((type) => type === "audio");
	return APP_PERMISSIONS.has(request.permission);
}

export function installAppSessionPermissions(
	target: Pick<Session, "setPermissionCheckHandler" | "setPermissionRequestHandler">,
	appOrigin: string,
): void {
	target.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) =>
		appSessionPermissionAllowed({
			permission,
			requester: requestingOrigin,
			isMainFrame: details.isMainFrame,
			embedder: details.embeddingOrigin,
			mediaTypes: details.mediaType ? [details.mediaType] : [],
		}, appOrigin));
	target.setPermissionRequestHandler((contents, permission, callback, details) =>
		callback(appSessionPermissionAllowed({
			permission,
			requester: details.requestingUrl,
			isMainFrame: details.isMainFrame,
			embedder: contents.getURL(),
			mediaTypes: ("mediaTypes" in details ? details.mediaTypes : undefined) ?? [],
		}, appOrigin)));
}

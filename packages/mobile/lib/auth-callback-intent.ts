import { completeSignInFromCallback } from "./account";
import { parseSharedArtifactLink } from "../../shared/artifacts/shared-artifact-link";
import { ARTIFACT_VIEWER_ORIGINS } from "./artifactViewer";
import { contentHash } from "./contentHash";
import { shareAppLink, shareLinkInPath } from "./cloud/shareLinks";
import { isShareLink, shareSheetOpen, shareWaiting } from "./shareLink";
import { reportOpenedBy, sessionTargetInPath } from "./telemetry/uiUsageRegistry";
import { markOpenedByNewLink, updateRestart } from "./updateRestartMark";

// The Orchestrator sign-in returns to ao-app://callback. On iOS the auth
// session captures that URL privately. On Android the Custom Tab delivers it to
// the activity as an ordinary deep link, into the running app or one it
// starts, and the sign-in is finished from it here (lib/account.ts). There is
// no /callback screen. A coding-agent sign-in returns to ao-app://agent-login
// the same way.
const AUTH_CALLBACK = /^(?:ao-app|aomobile):\/\/\/?(?:callback|agent-login)(?:[/?#]|$)/i;
/** What expo-router passes when no link opened the app. */
const ROOT_URL = /^(?:[\w.+-]+:)?\/*$/;
const ACCOUNT_CALLBACK = /^ao-app:\/\/callback(?:[?#]|$)/i;

export function isAuthCallback(path: string): boolean {
	return AUTH_CALLBACK.test(path);
}

/**
 * Keeps the sign-in redirect out of navigation. A warm link is ignored because
 * openAuthSessionAsync already consumed it; a cold start (the OS reclaimed the
 * app during sign-in) opens the app normally.
 */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | null {
	const restart = initial ? updateRestart() : null;
	if (restart) {
		// The link that opened the app before it restarted into an update, not a new one.
		if (restart.links.includes(contentHash(path))) return "/";
		if (!ROOT_URL.test(path)) markOpenedByNewLink();
	}
	if (isShareLink(path)) {
		if (!shareSheetOpen()) return "/share";
		// The sheet already open reads it: a share can arrive with the app active,
		// so no return to the foreground would tell it to.
		shareWaiting();
		return null;
	}
	const artifact = parseSharedArtifactLink(path, ARTIFACT_VIEWER_ORIGINS);
	if (artifact) return `/shared-artifact?url=${encodeURIComponent(artifact)}`;
	// A Cloud session someone shared (the control plane's page opens
	// ao-app://share/<code>) opens on the page that redeems it.
	const share = shareLinkInPath(path);
	if (share) return `/cloud/share?link=${encodeURIComponent(shareAppLink(share))}`;
	if (isAuthCallback(path)) {
		if (ACCOUNT_CALLBACK.test(path)) void completeSignInFromCallback(path, { coldStart: initial }).catch(() => {});
		return initial ? "/" : null;
	}
	// Every link the app opens passes here first, on a cold start too, before the
	// screen it names mounts. A home-screen launch passes the app's root URL, so
	// only a link that names a session marks the session as opened from a link.
	const target = sessionTargetInPath(path);
	if (target) reportOpenedBy("deep_link", target);
	return path;
}

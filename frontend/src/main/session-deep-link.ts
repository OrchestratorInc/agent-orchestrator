import { app } from "electron";
import { artifactLink, parseArtifactLink, parseSessionLink, sessionLink } from "../renderer/lib/session-links";

// ao://sessions/{project}/{session} opens a session from outside the app. The
// URL shape is the in-app contract in renderer/lib/session-links.ts; this module
// only decides whether an OS-delivered string may reach the renderer at all;
// accepted links then take the existing ao-app://sessions/… path, which the
// shell resolves. Links navigate and nothing else: they are never run,
// spawned, or handed to a shell, and only the sessions route is allowed through.

const SCHEME_PREFIX = /^ao:\/\//i;
const MAX_LINK_LENGTH = 2048;
// Whitespace and control characters, raw or after percent-decoding.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const UNSAFE_CHARACTERS = /[\s\u0000-\u001f\u007f]/;

export type SessionDeepLinkVerdict =
	| { ok: true; /** The same link on the existing ao-app://sessions/… path (shared/deep-links.ts). */ url: string }
	| { ok: false; reason: "malformed" | "unsupported" };

/** The first argv entry that claims the ao:// scheme. */
export function findSessionDeepLinkArg(argv: readonly string[]): string | undefined {
	return argv.find((value) => SCHEME_PREFIX.test(value));
}

/**
 * Gate for an OS-delivered ao:// string. Accepted links are re-encoded
 * canonically and handed on as `ao-app://sessions/…`, the form the shell's
 * existing session deep-link handler resolves (workspaces, hosts, terminated
 * sessions, artifacts). Rejected: `malformed` for anything that is not a
 * well-formed AO link (credentials, ports, other authorities, bad escapes,
 * query or fragment), `unsupported` for a well-formed link to another route.
 */
export function classifySessionDeepLink(raw: string): SessionDeepLinkVerdict {
	if (raw.length > MAX_LINK_LENGTH || UNSAFE_CHARACTERS.test(raw) || !SCHEME_PREFIX.test(raw)) return { ok: false, reason: "malformed" };
	// Some launchers (Windows browsers) append a slash to a bare URL.
	const rest = raw.replace(SCHEME_PREFIX, "").replace(/\/$/, "");
	const slash = rest.indexOf("/");
	const authority = (slash < 0 ? rest : rest.slice(0, slash)).toLowerCase();
	if (/[@:?#%]/.test(authority) || rest.includes("?") || rest.includes("#")) return { ok: false, reason: "malformed" };
	if (authority !== "sessions") return { ok: false, reason: authority ? "unsupported" : "malformed" };
	const normalized = `ao://sessions${slash < 0 ? "" : rest.slice(slash)}`;
	const artifact = parseArtifactLink(normalized);
	const target = artifact ?? parseSessionLink(normalized);
	if (!target) return { ok: false, reason: "malformed" };
	// Artifact file names may hold spaces; ids and control characters may not.
	if ([target.projectId, target.sessionId].some((part) => UNSAFE_CHARACTERS.test(part)) || CONTROL_CHARACTERS.test(artifact?.path ?? "")) return { ok: false, reason: "malformed" };
	const canonical = artifact ? artifactLink(artifact.projectId, artifact.sessionId, artifact.path) : sessionLink(target.projectId, target.sessionId);
	return { ok: true, url: `ao-app://${canonical.slice("ao://".length)}` };
}

/**
 * Claim ao:// for the packaged app only. A development build must never take
 * the scheme from the installed app (macOS binds it to the stock Electron.app,
 * Windows to a worktree script), so unpackaged builds leave it alone.
 */
export function registerSessionProtocol(
	isPackaged: boolean = app.isPackaged,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (!isPackaged) return false;
	// A packaged Linux build claims ao:// with ao-app:// through its own desktop
	// entry (linux-url-handler.ts): Electron's registration names a desktop file
	// an AppImage never installs.
	if (platform !== "linux") app.setAsDefaultProtocolClient("ao");
	return true;
}

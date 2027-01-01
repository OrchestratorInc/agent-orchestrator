// The page a loopback sign-in server (cloud-auth.ts, provider-auth-flow.ts)
// shows in the browser once the OAuth redirect lands: a quiet confirmation that
// matches the AuthKit sign-in page, in the browser's light or dark theme, with
// the mascot, one heading naming the service, at most one supporting line, and
// one next step. When this build
// owns the ao-app:// link, the success page also returns to Orchestrator on
// its own.
//
// It confirms only what has happened by the time it is sent: the provider
// authorized the sign-in. Claude and GitHub credentials are saved afterwards
// (the cloud:connectProviderAuth handler in cloud-auth.ts, and the renderer
// for GitHub), and that save can still fail, so the desktop app reports it,
// not this page.
//
// Used by Claude Code and GitHub sign-in in every build, and by Orchestrator Cloud
// sign-in only when it uses a loopback redirect (development builds, or an
// AO_CLOUD_AUTH_REDIRECT override). Packaged Cloud sign-in returns through a
// hosted HTTPS page instead (resolveCloudAuthRedirect).
//
// Everything is inline: the page is served by a one-shot local server that
// closes right after this response, so it can't ask that server for anything
// else. The logo is bundled at build time and embedded as a data URL; system
// fonts stand in for Geist.

import logoSvg from "../../assets/ao-logo.svg?raw";

export type AuthCallbackProvider = "cloud" | "claude-code" | "github" | "agy";

/**
 * Brings Orchestrator to the front. No ao-app:// handler acts on this host, so
 * opening it only focuses the app's window (main.ts handleCloudDeepLinkAndFocus).
 */
export const APP_RETURN_URL = "ao-app://open";

/**
 * The return link for a sign-in page, only when this build owns ao-app://.
 * A development build signing in through a loopback redirect gives the scheme
 * to the installed app (registerCloudProtocol), so following the link there
 * would bring up the wrong app.
 */
export function authCallbackReturnUrl(isPackaged: boolean): string | undefined {
	return isPackaged ? APP_RETURN_URL : undefined;
}

export interface AuthCallbackPage {
	provider: AuthCallbackProvider;
	ok: boolean;
	/** GitHub only: the signed-in login, shown on the success page. */
	login?: string;
	/** Where the page sends the browser back to the app, if anywhere. */
	returnUrl?: string;
}

// An <img> rather than inline markup, so the logo's own ids and style can't
// clash with the page's, and its baton follows the page's light or dark scheme.
const LOGO_SRC = `data:image/svg+xml;base64,${Buffer.from(logoSvg).toString("base64")}`;

/** How long the success page shows before it returns to the app. */
const RETURN_DELAY_MS = 1500;

const PROVIDER_NAME: Record<AuthCallbackProvider, string> = {
	cloud: "Orchestrator",
	"claude-code": "Claude Code",
	github: "GitHub",
	agy: "Antigravity",
};

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

// The look of the AuthKit sign-in page the person just came from: the app's
// Orchestrate page and button colours, its type sizes and its primary button.
// The button fits its label: there is no field here for it to line up with.
const STYLES = `
:root {
	color-scheme: light dark;
	--bg: #fbfaf9;
	--fg: #121111;
	--muted: #5f5d5c;
	--ring: #8c8c8c;
	--button: #201f1e;
	--button-fg: #f6f5f4;
	--button-shadow: inset 0 0 0 0.5px #00002d17, inset 0 -2px 1px #0000330f,
		inset 0 4px 2px -2px #ffffff40, inset 0 1px 1px #ffffff33;
	--button-sheen: #00002d17;
	--button-hover: rgb(255 255 255 / 0.10);
}
@media (prefers-color-scheme: dark) {
	:root {
		--bg: #1c1b1a;
		--fg: #f6f5f4;
		--muted: #a9a7a6;
		--ring: #878685;
		--button: #e0dfde;
		--button-fg: #1c1b1a;
		--button-shadow: inset 0 0 0 0.5px #ffffff1a, inset 0 4px 2px -2px #ffffff26,
			inset 0 1px 1px #fff6, inset 0 -1px 1px #0006;
		--button-sheen: #d3edf81d;
		--button-hover: rgb(255 255 255 / 0.14);
	}
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body {
	background: var(--bg);
	color: var(--fg);
	font: 14px/20px -apple-system, BlinkMacSystemFont, "Geist", ui-sans-serif, system-ui, "Segoe UI", sans-serif;
	-webkit-font-smoothing: antialiased;
}
main {
	width: min(100%, 340px);
	min-height: 100%;
	margin: 0 auto;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	padding: 24px 0;
	text-align: center;
}
.mark { display: block; width: 56px; height: 56px; object-fit: contain; margin: 0 0 16px; }
h1 { margin: 0; font-size: 22px; line-height: 28px; font-weight: 600; letter-spacing: -0.01em; text-wrap: balance; }
p { margin: 8px 0 0; color: var(--muted); text-wrap: balance; }
p strong { color: var(--fg); font-weight: 500; }
.return {
	position: relative;
	isolation: isolate;
	display: flex;
	align-items: center;
	justify-content: center;
	height: 32px;
	margin-top: 28px;
	padding: 0 16px;
	border-radius: 12px;
	color: var(--button-fg);
	font-size: 14px;
	font-weight: 500;
	text-decoration: none;
	-webkit-tap-highlight-color: transparent;
	background-color: var(--button);
	background-image: linear-gradient(to bottom, transparent 50%, var(--button-sheen)),
		linear-gradient(to bottom, transparent 50%, var(--button) 80%);
	box-shadow: var(--button-shadow), inset 0 0 0 0.5px var(--button);
	transition: transform 150ms cubic-bezier(0.23, 1, 0.32, 1);
}
.return::after {
	content: "";
	position: absolute;
	inset: 0;
	z-index: -1;
	border-radius: inherit;
	pointer-events: none;
	background-color: var(--button-hover);
	background-image: linear-gradient(#0000001f, transparent 70%);
	opacity: 0;
	transition: opacity 150ms cubic-bezier(0.23, 1, 0.32, 1);
}
.return:active { transform: scale(0.97); }
.return:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
@media (hover: hover) and (pointer: fine) {
	.return:hover::after { opacity: 1; }
	.return:active::after { opacity: 0; }
}
@media (prefers-reduced-motion: reduce) {
	.return { transition: none; }
	.return:active { transform: none; }
}
`;

/** The full HTML document for a loopback sign-in callback response. */
export function renderAuthCallbackPage({ provider, ok, login, returnUrl }: AuthCallbackPage): string {
	const name = PROVIDER_NAME[provider];
	const title = ok ? `Signed in to ${name}` : `Couldn’t sign in to ${name}`;
	// The one supporting line: the GitHub account when there is one, the retry
	// on a failure, and, with no return link, what to do with the tab.
	const lines: string[] = [];
	if (ok && login) lines.push(`Authenticated as <strong>${escapeHtml(login)}</strong>.`);
	if (!ok) lines.push("Try signing in again from Orchestrator.");
	if (!returnUrl) lines.push("You can close this tab.");
	const supporting = lines.length ? `<p>${lines.join(" ")}</p>` : "";
	const action = returnUrl
		? `<a class="return" href="${escapeHtml(returnUrl)}">Return to Orchestrator</a>`
		: "";
	// Success returns on its own; a failure waits, so the person reads it.
	// Opened from script rather than a meta refresh, which some browsers won't
	// follow to an app link. The link stays for a browser that blocked it.
	const script = ok && returnUrl
		? `<script>setTimeout(function(){location.href=${JSON.stringify(returnUrl)};},${RETURN_DELAY_MS});</script>`
		: "";
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<main>
	<img class="mark" src="${LOGO_SRC}" alt="" width="56" height="56">
	<h1>${escapeHtml(title)}</h1>
	${supporting}
	${action}
</main>
${script}
</body>
</html>`;
}

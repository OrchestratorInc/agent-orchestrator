import { createWebBridge } from "./bridge";
import { readGatewaySession, startSignIn, type GatewaySession } from "./gateway";
import { openAddressLink } from "./links";
import { installLocalDaemon } from "./local-daemon";

const SESSION_CHANNEL = "ao-web-session";

/** Another tab signing out or changing account ends this one too: they share one session. */
function followSession(account: string | null) {
	const channel = new BroadcastChannel(SESSION_CHANNEL);
	channel.onmessage = ({ data }: MessageEvent<string | null>) => {
		if (data !== account) location.reload();
	};
	channel.postMessage(account);
	let checking: Promise<void> | undefined;
	return {
		signedOut: () => channel.postMessage(null),
		check: () => (checking ??= readGatewaySession()
			.then((session) => {
				const current = session.account?.user.id ?? null;
				if (current === account) return;
				channel.postMessage(current);
				location.reload();
			})
			.catch(() => undefined)
			.finally(() => {
				checking = undefined;
			})),
	};
}

async function showSignIn(problem?: "failed" | "unavailable"): Promise<void> {
	const { renderWebSignIn } = await import("../renderer/web-sign-in");
	await renderWebSignIn({ problem, onRetry: () => location.reload(), onSignIn: startSignIn });
}

async function start(): Promise<void> {
	document.documentElement.classList.add("web-app");
	const failed = new URLSearchParams(location.search).get("sign_in") === "failed";
	if (failed) history.replaceState(null, "", `/${location.hash}`);
	openAddressLink();
	let session: GatewaySession;
	try {
		session = await readGatewaySession();
	} catch {
		return showSignIn("unavailable");
	}
	const sessionEnd = followSession(session.account?.user.id ?? null);
	if (!session.account) return showSignIn(failed ? "failed" : undefined);
	installLocalDaemon(session.controlPlaneUrl);
	window.aoWeb = createWebBridge(session, sessionEnd);
	await import("../renderer/main");
}

void start();

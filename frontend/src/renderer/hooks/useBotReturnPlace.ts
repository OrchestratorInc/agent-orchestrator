import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

/** The last place outside a bot's page (a session, a project, home…), as an href. */
let placeBeforeBots: string | undefined;

function isBotPath(pathname: string) {
	return pathname.startsWith("/bots/") || pathname.startsWith("/orchestrators/");
}

/**
 * Keeps track of where the user was before they opened a bot, so leaving a
 * bot that is gone takes them back there. Mounted once in the shell.
 */
export function useRememberPlaceBeforeBots() {
	const router = useRouter();
	useEffect(() => {
		const remember = (location: { pathname: string; href: string }) => {
			if (!isBotPath(location.pathname)) placeBeforeBots = location.href;
		};
		// The router has no state yet in some hosts (a shell rendered in tests).
		const current = router.state?.location;
		if (current) remember(current);
		return router.subscribe("onResolved", ({ toLocation }) => remember(toLocation));
	}, [router]);
}

/** Leaves a bot's page for the place the user was before it, or home when there is none. */
export function useLeaveBot() {
	const navigate = useNavigate();
	return () => navigate({ href: placeBeforeBots ?? "/", replace: true });
}

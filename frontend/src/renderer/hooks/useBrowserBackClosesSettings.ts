import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { isWebApp } from "../lib/web-app";

/** Settings covers the page without a history entry, so in a browser Back closes it instead of moving the page underneath. */
export function useBrowserBackClosesSettings(close: (() => void) | undefined): void {
	const { history } = useRouter();
	const latest = useRef(close);
	latest.current = close;
	const open = Boolean(close);
	useEffect(() => {
		if (!isWebApp || !open) return;
		// The first page here has nothing before it to block: Back would leave the app.
		if (!history.canGoBack()) history.push(history.location.href);
		return history.block({
			enableBeforeUnload: false,
			blockerFn: ({ action }) => {
				if (action !== "BACK") return false;
				latest.current?.();
				return true;
			},
		});
	}, [history, open]);
}

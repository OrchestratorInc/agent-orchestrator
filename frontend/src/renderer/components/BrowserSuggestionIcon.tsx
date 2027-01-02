import { useEffect, useState } from "react";
import type { BrowserViewModel } from "../hooks/useBrowserView";
import { BrowserIcon } from "./icons";

function webOrigin(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
	} catch {
		return undefined;
	}
}

export function faviconForOpenTab(url: string, tabs: BrowserViewModel["tabs"]): string | undefined {
	const origin = webOrigin(url);
	if (!origin) return undefined;
	return tabs.find((tab) => tab.favicon && webOrigin(tab.url) === origin)?.favicon;
}

export function BrowserSuggestionIcon({ cachedFavicon, url, viewId }: { cachedFavicon?: string; url: string; viewId: string }) {
	const origin = webOrigin(url);
	const nativeCompositionEnabled = window.ao?.browser.nativeCompositionEnabled === true;
	const directFavicon = !nativeCompositionEnabled && origin ? `${origin}/favicon.ico` : undefined;
	const [favicon, setFavicon] = useState(cachedFavicon ?? directFavicon);
	useEffect(() => {
		setFavicon(cachedFavicon ?? directFavicon);
		const historyFavicon = window.ao?.browser.historyFavicon;
		if (cachedFavicon || !nativeCompositionEnabled || !viewId || typeof historyFavicon !== "function") return;
		let current = true;
		void historyFavicon({ viewId, url }).then(
			(nextFavicon) => {
				if (current && nextFavicon) setFavicon(nextFavicon);
			},
			() => undefined,
		);
		return () => {
			current = false;
		};
	}, [cachedFavicon, directFavicon, nativeCompositionEnabled, url, viewId]);
	if (!favicon) {
		return <BrowserIcon aria-hidden="true" className="size-icon-md shrink-0 text-settings-muted" />;
	}
	return (
		<img
			alt=""
			className="size-icon-md shrink-0 rounded-sm object-contain"
			onError={() => setFavicon(undefined)}
			src={favicon}
		/>
	);
}

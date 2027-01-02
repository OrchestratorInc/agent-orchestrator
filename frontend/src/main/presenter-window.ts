import type { BrowserWindow, HandlerDetails, WebContents, WindowOpenHandlerResponse } from "electron";
import { PRESENTER_WINDOW_NAME } from "../shared/presenter-window";
import { blocksRenderFrameNavigation } from "./render-frame-guard";

/**
 * A slide deck's second window. The app opens an empty page and draws in it
 * from its own document, so it loads nothing itself and needs no preload.
 * Undefined for any other window, which the caller then decides on.
 */
export function presenterWindowResponse({ frameName, url }: Pick<HandlerDetails, "frameName" | "url">): WindowOpenHandlerResponse | undefined {
	if (frameName !== PRESENTER_WINDOW_NAME || url !== "about:blank") return undefined;
	return {
		action: "allow",
		overrideBrowserWindowOptions: {
			width: 1120,
			height: 720,
			minWidth: 640,
			minHeight: 420,
			autoHideMenuBar: true,
			webPreferences: { preload: undefined, nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false, backgroundThrottling: false },
		},
	};
}

/** Keeps each presenter window on its empty page, and closes it with the app page that draws it. */
export function guardPresenterWindows(shell: WebContents): void {
	const open = new Set<BrowserWindow>();
	const closeAll = () => {
		for (const window of open) if (!window.isDestroyed()) window.destroy();
	};
	shell.on("did-create-window", (window, { frameName }) => {
		if (frameName !== PRESENTER_WINDOW_NAME) return;
		open.add(window);
		window.on("closed", () => open.delete(window));
		const contents = window.webContents;
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		contents.on("will-navigate", (event) => event.preventDefault());
		contents.on("will-frame-navigate", (event) => {
			if (!event.isMainFrame && event.frame && blocksRenderFrameNavigation(event.frame.url, event.url)) event.preventDefault();
		});
	});
	shell.on("did-navigate", closeAll);
	shell.once("destroyed", closeAll);
}

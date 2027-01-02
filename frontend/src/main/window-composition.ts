import type { BaseWindow, WebContents, WebContentsView } from "electron";

type MainWindowHost = Pick<BaseWindow, "contentView" | "isDestroyed" | "isFullScreen">;

export type WebContentsViewConstructor = new (options: {
	webPreferences: Electron.WebPreferences;
}) => WebContentsView;

export type WindowComposition = {
	shellView: WebContentsView;
	shellWebContents: WebContents;
	setOverlayOpen: (open: boolean) => void;
	/** Re-raise the shell after another native view was added above it. */
	restackShell: () => void;
	resize: () => void;
	dispose: () => void;
};

/**
 * Owns the explicit shell surface used by the native compositor.
 *
 * The native path uses a BaseWindow so there is no implicit BrowserWindow
 * renderer competing with this explicit shell surface. The main process can
 * then move the shell above/below the live browser page without a hidden blank
 * renderer covering it.
 */
export function createWindowComposition(options: {
	mainWindow: MainWindowHost;
	WebContentsView: WebContentsViewConstructor;
	preload: string;
	platform: NodeJS.Platform;
	allowShellDebugging?: boolean;
	/**
	 * Whether a native page is showing under the shell. The repaint nudge only
	 * guards that page, and it resizes the whole UI by a pixel, so an overlay
	 * opened with nothing beneath skips it. Defaults to true.
	 */
	hasLivePageBelow?: () => boolean;
}): WindowComposition {
	const shellView = new options.WebContentsView({
		webPreferences: {
			devTools: options.allowShellDebugging === true,
			preload: options.preload,
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			transparent: true,
		},
	});
	shellView.setBackgroundColor("#00000000");
	options.mainWindow.contentView.addChildView(shellView, 0);

	let overlayOpen = false;
	let lastWidth = -1;
	let lastHeight = -1;
	let shown = false;
	const resize = (): void => {
		if (options.mainWindow.isDestroyed?.()) return;
		const bounds = options.mainWindow.contentView.getBounds();
		if (bounds.width === lastWidth && bounds.height === lastHeight && shown) return;
		// Chromium trims a deactivated full-screen window by 1px; following it drops the hidden shell's saved frame.
		const trimmed = bounds.width === lastWidth && bounds.height === lastHeight - 1;
		if (shown && trimmed && options.platform === "win32" && options.mainWindow.isFullScreen()) return;
		lastWidth = bounds.width;
		lastHeight = bounds.height;
		shellView.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height });
		if (!shown) {
			shown = true;
			shellView.setVisible(true);
		}
	};
	options.mainWindow.contentView.on("bounds-changed", resize);

	// Force Chromium to rebuild the shell surface after reordering it. Identical
	// bounds are ignored, so nudge by one pixel and restore on the next tick.
	// The shell stays visible throughout; hiding either native view causes a flash.
	const forceSurfaceRefresh = (): void => {
		if (options.mainWindow.isDestroyed?.()) return;
		const bounds = options.mainWindow.contentView.getBounds();
		if (bounds.width <= 0 || bounds.height <= 0) return;
		const nudgedHeight = Math.max(1, bounds.height - 1);
		lastWidth = bounds.width;
		lastHeight = nudgedHeight;
		shellView.setBounds({ x: 0, y: 0, width: bounds.width, height: nudgedHeight });
		setTimeout(() => {
			if (options.mainWindow.isDestroyed?.()) return;
			const current = options.mainWindow.contentView.getBounds();
			lastWidth = current.width;
			lastHeight = current.height;
			shellView.setBounds({ x: 0, y: 0, width: current.width, height: current.height });
		}, 0);
	};

	const placeShell = (open: boolean, refresh = true): void => {
		if (open) {
			// Re-adding an existing child raises it above all page/DevTools views.
			options.mainWindow.contentView.addChildView(shellView);
		} else {
			// Index zero leaves every live native surface above the transparent shell.
			options.mainWindow.contentView.addChildView(shellView, 0);
		}
		// Restacking alone does not re-establish the shell's compositing surface:
		// on macOS the freshly-raised shell can present a stale surface that hides
		// the live page beneath it, leaving the viewport blank until some real
		// geometry change rebuilds it. (Symptom: blank on a fresh launch, but
		// correct at every size once the window has been resized or fullscreened
		// even once.) Re-applying identical bounds is a no-op, so nudge the height
		// by a pixel and restore it. Keep that repaint macOS-only: the stale
		// compositor surface has only been observed there.
		if (open && refresh && options.platform === "darwin") forceSurfaceRefresh();
	};

	const setOverlayOpen = (open: boolean): void => {
		if (overlayOpen === open) return;
		overlayOpen = open;
		// Every menu and dialog lands here. Without a live page below there is no
		// stale surface to fix, and the nudge would visibly jolt the bottom-pinned
		// composer by a pixel on each open.
		placeShell(open, options.hasLivePageBelow?.() ?? true);
	};

	// `addChildView` without an index appends on top, so a browser tab created
	// while an overlay is open (a long-lived update notice, a dialog during an
	// agent-driven `ao browser` action) would cover the raised shell until the
	// overlay toggled again. Put the shell back on top whenever that happens.
	const restackShell = (): void => {
		if (!overlayOpen || options.mainWindow.isDestroyed?.()) return;
		placeShell(true);
	};

	resize();

	return {
		shellView,
		shellWebContents: shellView.webContents,
		setOverlayOpen,
		restackShell,
		resize,
		dispose: () => {
			try {
				// Reading `contentView` on an already-destroyed BaseWindow throws
				// "Object has been destroyed". On window close the `closed` event
				// fires after the native window is gone, so both calls here can
				// throw — keep them together and out of the way of the shell
				// WebContents teardown below, which must always run.
				options.mainWindow.contentView.removeListener("bounds-changed", resize);
				options.mainWindow.contentView.removeChildView(shellView);
			} catch {
				// The BaseWindow may already have destroyed its content hierarchy.
			}
			try {
				shellView.webContents.close();
			} catch {
				// Explicit shell WebContents ownership is idempotent during teardown.
			}
		},
	};
}

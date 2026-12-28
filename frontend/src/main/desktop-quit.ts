type QuitEvent = { preventDefault(): void };

export type HideableWindow = {
	isDestroyed(): boolean;
	isVisible(): boolean;
	hide(): void;
};

/**
 * Hides every visible, non-destroyed window once a quit is irreversible so the
 * app disappears immediately while async daemon and browser teardown finishes.
 */
export function hideWindowsForQuit(windows: readonly HideableWindow[]): void {
	for (const window of windows) {
		if (!window.isDestroyed() && window.isVisible()) {
			window.hide();
		}
	}
}

export function createDesktopQuitController(options: {
	platform: NodeJS.Platform;
	hasTray(): boolean;
	isUpdateRestartRequested(): boolean;
	hasWindow(): boolean;
	closeWindow(): void;
	hideDock(): void;
	quit(): void;
	/** A quit ended hidden to the tray (telemetry). */
	hidden?(): void;
	/** The unsaved-draft guard kept the window a quit was hiding (telemetry). */
	hideCanceled?(): void;
}) {
	let quitCompletelyRequested = false;
	let hideDockOnWindowClosed = false;

	return {
		handleBeforeQuit(event: QuitEvent): boolean {
			if (
				options.platform !== "darwin" ||
				!options.hasTray() ||
				quitCompletelyRequested ||
				options.isUpdateRestartRequested()
			) return false;

			event.preventDefault();
			if (options.hasWindow()) {
				// Leave the Dock once the window is really gone: the draft guard can
				// still cancel the close.
				hideDockOnWindowClosed = true;
				// close(), not destroy(): the existing unsaved-draft guard still runs.
				options.closeWindow();
			} else {
				options.hideDock();
				options.hidden?.();
			}
			return true;
		},
		windowClosed(): void {
			if (!hideDockOnWindowClosed) return;
			hideDockOnWindowClosed = false;
			options.hideDock();
			options.hidden?.();
		},
		windowCloseCanceled(): void {
			if (hideDockOnWindowClosed) options.hideCanceled?.();
			hideDockOnWindowClosed = false;
		},
		quitCompletely(): void {
			quitCompletelyRequested = true;
			options.quit();
		},
		cancelQuit(): void {
			quitCompletelyRequested = false;
		},
	};
}

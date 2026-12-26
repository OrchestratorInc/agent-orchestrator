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

// Homebrew's `uninstall quit:` gives up on an app within seconds.
export const EXTERNAL_QUIT_DEADLINE_MS = 5_000;

// Electron sends every quit through before-quit; one not marked by backgroundQuit() came from outside the app.
export function createDesktopQuitController(options: {
	platform: NodeJS.Platform;
	hasTray(): boolean;
	isUpdateRestartRequested(): boolean;
	hasWindow(): boolean;
	closeWindow(): void;
	hideDock(): void;
	quit(): void;
	/** An outside quit is about to exit the process (agents should be kept). */
	externalQuitStarted(): void;
	/** Ends the process without waiting for cleanup. */
	exit(): void;
	externalQuitDeadlineMs?: number;
	/** A quit ended hidden to the tray (telemetry). */
	hidden?(): void;
	/** The unsaved-draft guard kept the window a quit was hiding (telemetry). */
	hideCanceled?(): void;
}) {
	let quitCompletelyRequested = false;
	let externalQuitRequested = false;
	let backgroundQuitRequested = false;
	let hideDockOnWindowClosed = false;
	let deadline: ReturnType<typeof setTimeout> | undefined;

	const clearDeadline = () => {
		if (deadline) clearTimeout(deadline);
		deadline = undefined;
	};

	return {
		handleBeforeQuit(event: QuitEvent): boolean {
			if (
				options.platform !== "darwin" ||
				!options.hasTray() ||
				quitCompletelyRequested ||
				options.isUpdateRestartRequested()
			) return false;

			if (!backgroundQuitRequested) {
				quitCompletelyRequested = true;
				externalQuitRequested = true;
				options.externalQuitStarted();
				return false;
			}
			backgroundQuitRequested = false;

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
		isOutsideQuit(): boolean {
			// Recorded first: quit cleanup tears the tray down before the last continuation.
			if (externalQuitRequested) return true;
			if (
				options.platform !== "darwin" ||
				!options.hasTray() ||
				options.isUpdateRestartRequested()
			) return false;
			return !quitCompletelyRequested && !backgroundQuitRequested;
		},
		isBackgroundQuit(): boolean {
			return backgroundQuitRequested;
		},
		/** Call only once the synchronous draft guard has passed. */
		startCleanupDeadline(): void {
			if (!externalQuitRequested || deadline !== undefined) return;
			deadline = setTimeout(() => {
				options.exit();
			}, options.externalQuitDeadlineMs ?? EXTERNAL_QUIT_DEADLINE_MS);
		},
		/** Orchestrator's own Quit: on macOS with the tray this only closes the window. */
		backgroundQuit(): void {
			backgroundQuitRequested = true;
			try {
				options.quit();
			} finally {
				// before-quit runs synchronously inside app.quit().
				backgroundQuitRequested = false;
			}
		},
		windowClosed(): void {
			if (!hideDockOnWindowClosed) return;
			hideDockOnWindowClosed = false;
			options.hideDock();
			options.hidden?.();
		},
		/** Returns true when this canceled a full or outside quit. */
		windowCloseCanceled(): boolean {
			if (hideDockOnWindowClosed) options.hideCanceled?.();
			hideDockOnWindowClosed = false;
			const quitWasPending = quitCompletelyRequested;
			quitCompletelyRequested = false;
			externalQuitRequested = false;
			clearDeadline();
			return quitWasPending;
		},
		quitCompletely(): void {
			quitCompletelyRequested = true;
			options.quit();
		},
		cancelQuit(): void {
			quitCompletelyRequested = false;
			externalQuitRequested = false;
			clearDeadline();
		},
	};
}

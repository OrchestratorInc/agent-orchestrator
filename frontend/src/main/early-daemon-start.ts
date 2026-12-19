/**
 * Whether this launch may spawn the daemon while Electron is still starting,
 * instead of after app.whenReady(). The daemon needs nothing from a ready app,
 * and on macOS and Linux its spawn sat behind Electron's own startup (about a
 * second on a cold launch) and the window setup after it, so the sidebar waited
 * on a daemon that started late.
 *
 * A packaged macOS build outside /Applications is left alone: whenReady may move
 * it there (relaunching from the new path) or hand off to a newer installed copy
 * and quit, and a daemon spawned from the old bundle first would be the wrong
 * one. Windows starts it alongside the window at app ready instead (about
 * 0.3 s into a launch there); its login-shell probe already starts with the
 * process, so starting before ready would win little.
 */
export function startsDaemonBeforeAppReady(input: {
	platform: NodeJS.Platform;
	isPackaged: boolean;
	inApplicationsFolder: () => boolean;
}): boolean {
	if (input.platform === "linux") return true;
	if (input.platform !== "darwin") return false;
	return !input.isPackaged || input.inApplicationsFolder();
}

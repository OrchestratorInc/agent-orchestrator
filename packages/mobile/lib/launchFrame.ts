/**
 * Whether the app has drawn its first frame since the process started.
 *
 * A page that first renders before that frame opens under the splash screen:
 * nothing slides in, whatever opened it (the launch's route restore, a
 * notification, a link), and no `transitionEnd` ever arrives for it. Such a
 * page draws its body at once rather than holding it for a slide.
 *
 * Marked by the root's first animation frame (TelemetryManager, beside the
 * launch's "visible" time). Free of React Native imports so rules that read it
 * stay unit-testable.
 */
let shown = false;

export function markLaunchFrameShown(): void {
	shown = true;
}

export function launchFrameShown(): boolean {
	return shown;
}

/** Test only: a new process. */
export function resetLaunchFrameForTest(): void {
	shown = false;
}

/**
 * Whether the app has drawn its first frame since the process started, and
 * which session pages were opened before it.
 *
 * A page opened before that frame (by the launch's route restore, a
 * notification, a link) is pushed while nothing is on screen yet: its slide is
 * over, or in its last moments, when the app first shows. Such a page draws its
 * body at once rather than holding it for the slide.
 *
 * "Opened" is when the page is sent for, not when its body mounts. The chat's
 * body mounts only once the board's sessions are read from the phone, some
 * 20 ms after its route renders, and on a fast phone the first frame can land
 * in that gap. Judged at the body's mount, such a launch counted as an
 * ordinary push and held the transcript for the slide. On an iPhone 17 Pro Max
 * (Release build) that was 16 of 48 launches back into a chat, each showing
 * its transcript at about 1.0 s where the others took 0.4 to 0.5 s, and later
 * than before the launch rule existed (0.9 s). So the route restore and the
 * session route note the page as they open it, and the body asks about its
 * own session: of 47 launches judged this way, 17 met the same gap and none
 * took longer than 0.9 s (median 0.4 s).
 *
 * The first frame is marked by the root's first animation frame
 * (TelemetryManager, beside the launch's "visible" time). Free of React Native
 * imports so rules that read it stay unit-testable.
 */
let shown = false;
const openedUnderLaunch = new Set<string>();

export function markLaunchFrameShown(): void {
	shown = true;
}

export function launchFrameShown(): boolean {
	return shown;
}

/** A session's page is being opened now. Before the first frame, it opens under the launch. */
export function noteSessionPageOpening(sessionId: string): void {
	if (!shown && sessionId) openedUnderLaunch.add(sessionId);
}

/** Whether this session's page was opened under the launch, however long its body took to mount. */
export function sessionPageOpenedUnderLaunch(sessionId: string): boolean {
	return !shown || openedUnderLaunch.has(sessionId);
}

/** The page has gone: opening the same session again is an ordinary push. */
export function forgetSessionPageOpening(sessionId: string): void {
	openedUnderLaunch.delete(sessionId);
}

/** Test only: a new process. */
export function resetLaunchFrameForTest(): void {
	shown = false;
	openedUnderLaunch.clear();
}

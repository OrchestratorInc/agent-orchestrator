/**
 * Leaves a page that holds itself with `usePreventRemove`.
 *
 * React Navigation 8 holds a re-dispatched removal again, so a page that
 * decides to leave has to let go of its hold first. `repeat` lets go and
 * dispatches in the same commit, and letting go also changes the page's native
 * screen (its native dismissal and back button menu follow the hold). On
 * Android, react-native-screens throws when that change lands in the commit
 * that pops the page ("The specified child already has a parent"), and the app
 * goes black. So the hold is let go now and the removal runs two frames later,
 * once the change has been committed.
 */
export function leaveThroughHold(
	letGo: () => void,
	leave: () => void,
	nextFrame: (callback: () => void) => unknown = requestAnimationFrame,
): void {
	letGo();
	nextFrame(() => nextFrame(leave));
}

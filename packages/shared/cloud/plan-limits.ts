/**
 * How a Cloud plan's limits read, shared by the desktop and the phone.
 */

/** Stripe product metadata has no value for unlimited, so a plan without a cap on its total sessions carries a very large one. */
const UNLIMITED_SESSIONS_FROM = 1000;

/** Whether a plan's cap on total sessions, running and paused, is shown as unlimited. Never for how many run at once. */
export function isUnlimitedSessionTotal(maxActiveSandboxes: number): boolean {
	return maxActiveSandboxes >= UNLIMITED_SESSIONS_FROM;
}

/** Whether the usage window can stop work before the week does; if not, it is no limit to show. */
export function usageWindowApplies(windowLimit: number, weeklyLimit: number): boolean {
	return weeklyLimit <= 0 || windowLimit < weeklyLimit;
}

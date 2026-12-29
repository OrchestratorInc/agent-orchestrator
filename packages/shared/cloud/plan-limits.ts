/**
 * How a Cloud plan's limits read, shared by the desktop and the phone.
 */

/** Whether the usage window can stop work before the week does; if not, it is no limit to show. */
export function usageWindowApplies(windowLimit: number, weeklyLimit: number): boolean {
	return weeklyLimit <= 0 || windowLimit < weeklyLimit;
}

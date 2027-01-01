/** The zone a schedule's words can end with. */
const ZONE_SUFFIX = / \([^()]+\)$/;

/** When a routine runs, and its time zone when that is not the phone's. An older computer sends no `timezone`, and its words show as they are. */
export function routineScheduleText({ scheduleText, timezone }: { scheduleText: string; timezone?: string }, here = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
	if (!timezone) return scheduleText;
	const words = scheduleText.replace(ZONE_SUFFIX, "");
	return sameTimeZone(timezone, here) ? words : `${words} (${timezone})`;
}

const WEEK_MS = 7 * 24 * 60 * 60_000;

/** The same clock all year, so the old and new names of one zone (Asia/Calcutta, Asia/Kolkata) match. */
export function sameTimeZone(a: string, b: string): boolean {
	if (a === b) return true;
	const clock = (timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
	try {
		const [first, second, now] = [clock(a), clock(b), Date.now()];
		// Every week, not two dates: Morocco leaves its usual offset for Ramadan alone.
		return Array.from({ length: 53 }, (_, week) => now + week * WEEK_MS).every((at) => first.format(at) === second.format(at));
	} catch {
		return false;
	}
}

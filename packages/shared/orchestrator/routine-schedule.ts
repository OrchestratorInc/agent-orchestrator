/** A routine's schedule as a daemon or Cloud sends it: in words, in the zone it runs in. */
export type RoutineSchedule = { scheduleText: string; timezone?: string };

const ZONE_SUFFIX = / \(([^()]+)\)$/;
const RAW_CRON = /^[\d*?,/-]+(\s+\S+){4}$/;

/**
 * When a routine runs, as a list of routines shows it: the server's words, then its time zone when that is not the viewer's.
 * An older server answers an unusual schedule with the cron expression itself; that reads as `custom` instead.
 */
export function routineScheduleText({ scheduleText, timezone }: RoutineSchedule, custom = "Custom schedule", here = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
	const words = scheduleText.replace(ZONE_SUFFIX, "").trim();
	// A daemon from before `timezone` names a routine's own zone only in the text.
	const zone = timezone || ZONE_SUFFIX.exec(scheduleText)?.[1];
	const shown = RAW_CRON.test(words) ? custom : words;
	return !zone || sameTimeZone(zone, here) ? shown : `${shown} (${zone})`;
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

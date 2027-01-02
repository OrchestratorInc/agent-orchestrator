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

/** Whether two names are one zone (Asia/Kolkata and Asia/Calcutta). */
function sameTimeZone(a: string, b: string): boolean {
	if (a === b) return true;
	try {
		const canonical = (timeZone: string) => new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone;
		return canonical(a) === canonical(b);
	} catch {
		return false;
	}
}

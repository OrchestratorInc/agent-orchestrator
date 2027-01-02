import { routineScheduleText as inWords } from "../../../shared/orchestrator/routine-schedule";

/** Desktop's words for when a routine runs. Zones are compared by their clock, since a phone need not know a zone's other name. */
export function routineScheduleText({ scheduleText, timezone }: { scheduleText: string; timezone?: string }, here = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
	const zone = timezone || / \(([^()]+)\)$/.exec(scheduleText)?.[1];
	return inWords({ scheduleText, timezone: zone && sameTimeZone(zone, here) ? here : zone }, undefined, here);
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

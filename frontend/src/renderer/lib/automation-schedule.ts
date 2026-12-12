export type SchedulePreset = "daily" | "weekdays" | "weekly" | "custom";
export type CustomFrequency = "daily" | "weekly" | "weekdays" | "monthly";
export type WeekdayCode = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";

export const WEEKDAY_CODES: WeekdayCode[] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

export type ScheduleFields = {
	preset: SchedulePreset;
	time: string;
	customFrequency: CustomFrequency;
	monthDay: string;
	weekday: WeekdayCode;
	hour: string;
	minute: string;
	/** Original anchored or unmapped RRULE, preserved until a schedule edit. */
	legacyRaw: string | null;
};

export function normalizeWeekday(value: string | undefined): WeekdayCode {
	const upper = value?.trim().toUpperCase();
	if (upper && WEEKDAY_CODES.includes(upper as WeekdayCode)) return upper as WeekdayCode;
	return "MO";
}

export function nowLocalHHMM(): string {
	const now = new Date();
	return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
}

function parseRRuleParts(rruleText: string): Record<string, string> {
	const trimmed = rruleText.trim();
	const lines = trimmed.split("\n").map((line) => line.trim()).filter(Boolean);
	const rawRule =
		lines.length === 1 && lines[0].startsWith("RRULE:")
			? lines[0].slice("RRULE:".length)
			: lines.find((line) => line.startsWith("RRULE:"))?.slice("RRULE:".length) ?? trimmed;
	return Object.fromEntries(
		rawRule.split(";").map((part) => {
			const [key, ...value] = part.split("=");
			return [key, value.join("=")];
		}),
	);
}

function isSimpleDaily(parts: Record<string, string>): boolean {
	const keys = Object.keys(parts).sort().join(",");
	return (
		parts.FREQ === "DAILY" &&
		parts.BYHOUR !== undefined &&
		parts.BYMINUTE !== undefined &&
		parts.BYSECOND === "0" &&
		keys === "BYHOUR,BYMINUTE,BYSECOND,FREQ"
	);
}

function isSimpleWeekly(parts: Record<string, string>): boolean {
	const keys = Object.keys(parts).sort().join(",");
	const weekday = parts.BYDAY?.split(",")[0];
	return (
		parts.FREQ === "WEEKLY" &&
		weekday !== undefined &&
		!parts.BYDAY?.includes(",") &&
		WEEKDAY_CODES.includes(weekday as WeekdayCode) &&
		parts.BYHOUR !== undefined &&
		parts.BYMINUTE !== undefined &&
		parts.BYSECOND === "0" &&
		keys === "BYDAY,BYHOUR,BYMINUTE,BYSECOND,FREQ"
	);
}

function isSimpleMonthly(parts: Record<string, string>): boolean {
	const keys = Object.keys(parts).sort().join(",");
	return (
		parts.FREQ === "MONTHLY" &&
		/^(?:[1-9]|[12]\d|3[01])$/.test(parts.BYMONTHDAY ?? "") &&
		parts.BYHOUR !== undefined &&
		parts.BYMINUTE !== undefined &&
		parts.BYSECOND === "0" &&
		keys === "BYHOUR,BYMINUTE,BYMONTHDAY,BYSECOND,FREQ"
	);
}

export function scheduleFieldsFromRRule(rruleText: string): ScheduleFields {
	const trimmed = rruleText.trim();
	const defaultTime = nowLocalHHMM();
	const [defaultHour, defaultMinute] = defaultTime.split(":");
	const emptyCustom = (): ScheduleFields => ({
		preset: "custom",
		time: defaultTime,
		customFrequency: "monthly",
		monthDay: "1",
		weekday: "MO",
		hour: defaultHour,
		minute: defaultMinute,
		legacyRaw: trimmed || null,
	});

	if (!trimmed) {
		return {
			preset: "daily",
			time: defaultTime,
			customFrequency: "daily",
			monthDay: "1",
			weekday: "MO",
			hour: defaultHour,
			minute: defaultMinute,
			legacyRaw: null,
		};
	}

	const lines = trimmed.split("\n").map((line) => line.trim()).filter(Boolean);
	const anchored = lines.length === 2 &&
		(lines[0].startsWith("DTSTART:") || lines[0].startsWith("DTSTART;TZID=")) &&
		lines[1].startsWith("RRULE:");
	if ((lines.length > 1 && !anchored) || trimmed.includes("INTERVAL=")) {
		return emptyCustom();
	}
	// Saved daemon rules include an anchor. Show their actual schedule while
	// preserving that anchor until the user explicitly changes the schedule.
	const legacyRaw = anchored ? trimmed : null;

	const parts = parseRRuleParts(trimmed);
	const hour = parts.BYHOUR ?? defaultHour;
	const minute = parts.BYMINUTE ?? defaultMinute;
	const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
	// Every simple form represents exactly one clock time. Lists and other
	// unsupported values must retain the raw rule and valid fallback fields.
	if (!parseTimeValue(time)) return emptyCustom();

	if (isSimpleDaily(parts)) {
		return {
			preset: "daily",
			time,
			customFrequency: "daily",
			monthDay: "1",
			weekday: "MO",
			hour,
			minute,
			legacyRaw,
		};
	}
	if (
		parts.FREQ === "WEEKLY" && parts.BYDAY === "MO,TU,WE,TH,FR" &&
		parts.BYHOUR !== undefined && parts.BYMINUTE !== undefined && parts.BYSECOND === "0" &&
		Object.keys(parts).sort().join(",") === "BYDAY,BYHOUR,BYMINUTE,BYSECOND,FREQ"
	) {
		return {
			preset: "weekdays", time, customFrequency: "weekdays", monthDay: "1",
			weekday: "MO", hour, minute, legacyRaw,
		};
	}
	if (isSimpleWeekly(parts)) {
		return {
			preset: "weekly",
			time,
			customFrequency: "weekly",
			monthDay: "1",
			weekday: normalizeWeekday(parts.BYDAY),
			hour,
			minute,
			legacyRaw,
		};
	}
	if (isSimpleMonthly(parts)) {
		return {
			preset: "custom",
			time,
			customFrequency: "monthly",
			monthDay: parts.BYMONTHDAY,
			weekday: "MO",
			hour,
			minute,
			legacyRaw,
		};
	}

	return emptyCustom();
}

export function buildRRuleFromSchedule(fields: ScheduleFields): string {
	if (fields.legacyRaw) return fields.legacyRaw;
	if (fields.preset !== "custom") {
		const parsed = parseTimeValue(fields.time);
		const hour = parsed?.hour ?? 0;
		const minute = parsed?.minute ?? 0;
		if (fields.preset === "daily") {
			return `FREQ=DAILY;BYHOUR=${hour};BYMINUTE=${minute};BYSECOND=0`;
		}
		const days = fields.preset === "weekdays" ? "MO,TU,WE,TH,FR" : fields.weekday;
		return `FREQ=WEEKLY;BYDAY=${days};BYHOUR=${hour};BYMINUTE=${minute};BYSECOND=0`;
	}
	const parsed = parseHourMinute(fields.hour, fields.minute);
	const hour = parsed?.hour ?? 0;
	const minute = parsed?.minute ?? 0;
	const monthDay = Number(fields.monthDay);
	if (fields.customFrequency === "daily") {
		return `FREQ=DAILY;BYHOUR=${hour};BYMINUTE=${minute};BYSECOND=0`;
	}
	if (fields.customFrequency === "weekdays") {
		return `FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=${hour};BYMINUTE=${minute};BYSECOND=0`;
	}
	if (fields.customFrequency === "weekly") {
		return `FREQ=WEEKLY;BYDAY=${fields.weekday};BYHOUR=${hour};BYMINUTE=${minute};BYSECOND=0`;
	}
	return `FREQ=MONTHLY;BYMONTHDAY=${monthDay};BYHOUR=${hour};BYMINUTE=${minute};BYSECOND=0`;
}

export function schedulesEqual(a: ScheduleFields, b: ScheduleFields): boolean {
	return (
		a.preset === b.preset &&
		a.time === b.time &&
		a.customFrequency === b.customFrequency &&
		a.monthDay === b.monthDay &&
		a.weekday === b.weekday &&
		a.hour === b.hour &&
		a.minute === b.minute &&
		a.legacyRaw === b.legacyRaw
	);
}

/** 24-hour clock values as HH:mm. Empty means unset. */
export function parseTimeValue(value: string): { hour: number; minute: number } | null {
	const match = value.trim().match(/^(\d{2}):(\d{2})$/);
	if (!match) return null;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	if (hour > 23 || minute > 59) return null;
	return { hour, minute };
}

export function clampHourDraft(raw: string): string {
	const digits = raw.replace(/\D/g, "").slice(0, 2);
	if (digits.length === 0) return "";
	if (digits.length === 1) return digits;
	const hour = Number(digits);
	if (hour > 23) return "23";
	return digits;
}

export function clampMinuteDraft(raw: string): string {
	const digits = raw.replace(/\D/g, "").slice(0, 2);
	if (digits.length === 0) return "";
	if (digits.length === 1) return digits;
	const minute = Number(digits);
	if (minute > 59) return "59";
	return digits;
}

export function clampMonthDayDraft(raw: string): string {
	const digits = raw.replace(/\D/g, "").slice(0, 2);
	if (digits.length === 0) return "";
	const day = Number(digits);
	if (day < 1) return "1";
	if (day > 31) return "31";
	return String(day);
}

export function parseHourMinute(hour: string, minute: string): { hour: number; minute: number } | null {
	if (!/^\d{1,2}$/.test(hour.trim()) || !/^\d{1,2}$/.test(minute.trim())) return null;
	const h = Number(hour);
	const m = Number(minute);
	if (h > 23 || m > 59) return null;
	return { hour: h, minute: m };
}

/** Digits-only draft → HH:mm, rejecting any digit that would make an invalid clock. */
export function formatTimeDraft(raw: string): string {
	const out: string[] = [];
	for (const ch of raw.replace(/\D/g, "")) {
		if (out.length >= 4) break;
		const digit = Number(ch);
		const pos = out.length;
		if (pos === 0) {
			if (digit > 2) {
				out.push("0", ch);
			} else {
				out.push(ch);
			}
			continue;
		}
		if (pos === 1) {
			if (Number(out[0]) === 2 && digit > 3) continue;
			out.push(ch);
			continue;
		}
		if (pos === 2) {
			if (digit > 5) continue;
			out.push(ch);
			continue;
		}
		out.push(ch);
	}
	const digits = out.slice(0, 4).join("");
	if (digits.length <= 2) return digits;
	return `${digits.slice(0, 2)}:${digits.slice(2)}`;
}

/** A recurrence rule reduced to what a person reads in a list: cadence and clock time. */
export type ScheduleSummary =
	| { kind: "daily"; time: { hour: number; minute: number } | null }
	| { kind: "weekdays"; time: { hour: number; minute: number } | null }
	| { kind: "weekly"; days: WeekdayCode[]; time: { hour: number; minute: number } | null }
	| { kind: "monthly"; day: number; time: { hour: number; minute: number } | null }
	| { kind: "other"; frequency: string | null; time: { hour: number; minute: number } | null };

/**
 * Summarizes a daemon RRULE (optionally with a DTSTART line) for display.
 * Rules with an interval, or day lists AO does not author, fall back to
 * `other` with only their frequency so the list never claims a cadence
 * the scheduler will not follow. Rules with several hours or minutes, and
 * hourly or minutely rules limited to some weekdays, fall back to `other`
 * with no frequency at all.
 */
export function describeSchedule(rruleText: string): ScheduleSummary {
	const parts = parseRRuleParts(rruleText);
	const frequency = parts.FREQ?.toLowerCase() || null;
	// Several hours or minutes (cron steps such as */15 or 0 */2), or an hourly
	// rule limited to some weekdays (0 * * * 1), fire at times no single
	// cadence or clock time describes, so claim neither.
	const multiTime = parts.BYHOUR?.includes(",") || parts.BYMINUTE?.includes(",");
	const subDailyOnDays = Boolean(parts.BYDAY) && (frequency === "hourly" || frequency === "minutely");
	if (multiTime || subDailyOnDays) return { kind: "other", frequency: null, time: null };
	const time = parts.BYHOUR !== undefined && parts.BYMINUTE !== undefined ? parseHourMinute(parts.BYHOUR, parts.BYMINUTE) : null;
	const simple = !parts.INTERVAL || parts.INTERVAL === "1";
	if (!simple) return { kind: "other", frequency, time };
	if (frequency === "daily" && !parts.BYDAY) return { kind: "daily", time };
	if (frequency === "weekly" || (frequency === "daily" && parts.BYDAY)) {
		const raw = parts.BYDAY?.split(",") ?? [];
		const days = raw.filter((day): day is WeekdayCode => WEEKDAY_CODES.includes(day as WeekdayCode));
		if (days.length === 0 || days.length !== raw.length) return { kind: "other", frequency, time };
		const ordered = WEEKDAY_CODES.filter((code) => days.includes(code));
		if (ordered.join(",") === "MO,TU,WE,TH,FR") return { kind: "weekdays", time };
		if (ordered.length === 7) return { kind: "daily", time };
		return { kind: "weekly", days: ordered, time };
	}
	if (frequency === "monthly" && /^(?:[1-9]|[12]\d|3[01])$/.test(parts.BYMONTHDAY ?? "")) {
		return { kind: "monthly", day: Number(parts.BYMONTHDAY), time };
	}
	return { kind: "other", frequency, time };
}

/** The next local wall-clock time a form schedule fires, or null when it cannot be read. */
export function nextScheduledRun(fields: ScheduleFields, from: Date = new Date()): Date | null {
	// An unfinished time would serialize as midnight, so a draft clock shows no preview.
	const clock = fields.preset === "custom" ? parseHourMinute(fields.hour, fields.minute) : parseTimeValue(fields.time);
	if (!clock) return null;
	const summary = describeSchedule(buildRRuleFromSchedule(fields));
	if (!summary.time || summary.kind === "other") return null;
	for (let offset = 0; offset <= 366; offset += 1) {
		const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset, summary.time.hour, summary.time.minute);
		if (day <= from) continue;
		const code = WEEKDAY_CODES[(day.getDay() + 6) % 7];
		const matches =
			summary.kind === "daily" ||
			(summary.kind === "weekdays" && day.getDay() !== 0 && day.getDay() !== 6) ||
			(summary.kind === "weekly" && summary.days.includes(code)) ||
			(summary.kind === "monthly" && day.getDate() === summary.day);
		if (matches) return day;
	}
	return null;
}

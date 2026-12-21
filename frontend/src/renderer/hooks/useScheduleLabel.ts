import { useTranslation } from "react-i18next";
import { describeSchedule, WEEKDAY_CODES, type WeekdayCode } from "../lib/automation-schedule";

/** "Weekdays at 9:00 AM": a rule's cadence and clock time as a person reads it. */
export function useScheduleLabel() {
	const { t, i18n } = useTranslation();
	const locale = i18n.resolvedLanguage;
	return (rrule: string) => {
		const summary = describeSchedule(rrule);
		// Rule times are wall-clock values in the automation's timezone, so format them without shifting.
		const time = summary.time
			? new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(new Date(Date.UTC(2000, 0, 1, summary.time.hour, summary.time.minute)))
			: null;
		const at = time ? "At" : "";
		switch (summary.kind) {
			case "daily":
				return t(`automations.summary.daily${at}`, { time });
			case "weekdays":
				return t(`automations.summary.weekdays${at}`, { time });
			case "weekly": {
				const shortDay = (day: WeekdayCode) => new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2026, 0, 5 + WEEKDAY_CODES.indexOf(day))));
				const days = summary.days.length === 1 ? t(`automations.weekday.${summary.days[0]}`) : summary.days.map(shortDay).join(", ");
				return t(`automations.summary.weekly${at}`, { days, time });
			}
			case "monthly":
				return t(`automations.summary.monthly${at}`, { day: summary.day, time });
			default:
				return summary.frequency
					? t(`automations.summary.other${at}`, { frequency: t(`automations.frequency.${summary.frequency}`, { defaultValue: summary.frequency }), time })
					: t("automations.summary.custom");
		}
	};
}

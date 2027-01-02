import type { TFunction } from "i18next";
import { formatRelativeTime } from "./usage-format";
import { staleReading } from "./usage-limits";

// Undefined follows the current report. Null is a saved measurement of unknown age.
export type LimitObservation = { previousObservation?: string | null };

export function observationLabel(window: LimitObservation, now: Date, t: TFunction, locale: string) {
	const at = window.previousObservation;
	if (at === undefined) return;
	if (at === null) return t("usage.cloudLimits.unknownAge");
	const age = t("usage.limits.staleFrom", { value: formatRelativeTime(at, now, locale) });
	return staleReading(at, now) ? `${age} · ${t("usage.cloudLimits.stale")}` : age;
}

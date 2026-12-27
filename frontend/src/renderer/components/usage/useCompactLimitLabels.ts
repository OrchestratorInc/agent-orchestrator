import { useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { formatLimitWindow, limitTone } from "../../lib/usage-limits";

/** Compact labels for the account picker, session summary and harness settings. */
export function useCompactLimitLabels(windows: readonly AgentAccountLimitWindow[]) {
	const { t, i18n } = useTranslation();
	const [now, setNow] = useState(() => new Date());
	const locale = i18n.language;
	const labels = windows.map((window) => {
		const { id, label } = window;
		const reading = formatLimitWindow(window, now, locale);
		if (reading.used === null) return { id, label, used: null, text: t(reading.status) };
		const { used, usedLabel, resetAt } = reading;
		const text = t("settings.codexAccounts.percentUsed", { value: usedLabel });
		const reset = resetAt === null ? null : new Date(resetAt);
		const sameDay = reset?.toDateString() === now.toDateString();
		const visible = reset && new Intl.DateTimeFormat(locale, sameDay ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(reset);
		return {
			id, label, used, usedLabel, text, resetAt, tone: limitTone(used),
			meterLabel: t("settings.codexAccounts.usedForLimit", { label, value: usedLabel }),
			resetText: visible ? t("settings.codexAccounts.capacityResets", { value: visible }) : t("usage.limits.unknownReset"),
			resetTitle: reset ? new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "long" }).format(reset) : undefined,
		};
	});

	// Redraw at the next reset, or at midnight when a date becomes today's
	// clock time. No timer for empty/expired readings and no extra data reads.
	const next = labels.reduce((at, row) => Math.min(at, row.resetAt ?? Infinity), Infinity);
	const updateAt = Number.isFinite(next) ? Math.min(next, new Date(now).setHours(24, 0, 0, 0)) : Infinity;
	useLayoutEffect(() => {
		if (!Number.isFinite(updateAt)) return;
		// If a late reading was already expired when it arrived, correct it
		// before paint, including when switching to another session.
		const delay = updateAt - Date.now();
		if (delay <= 0) {
			setNow(new Date());
			return;
		}
		const timer = setTimeout(() => setNow(new Date()), delay);
		return () => clearTimeout(timer);
	}, [updateAt]);
	return labels;
}

export type RelativeTimeMessageKey =
	| "time.justNow"
	| "time.minutesAgo"
	| "time.hoursAgo"
	| "time.daysAgo";

export type RelativeTimeTranslator = (
	key: RelativeTimeMessageKey,
	values?: Readonly<{ n: number }>,
) => string;

const defaultRelativeTimeTranslator: RelativeTimeTranslator = (key, values) => {
	const count = values?.n ?? 0;
	switch (key) {
		case "time.justNow":
			return "just now";
		case "time.minutesAgo":
			return `${count}m ago`;
		case "time.hoursAgo":
			return `${count}h ago`;
		case "time.daysAgo":
			return `${count}d ago`;
	}
};

export type FormatTimeCompactOptions = {
	now?: number | Date;
	translate?: RelativeTimeTranslator;
};

export function formatTimeCompact(
	isoDate: string | null | undefined,
	options: FormatTimeCompactOptions = {},
): string {
	const translate = options.translate ?? defaultRelativeTimeTranslator;
	if (!isoDate) {
		return translate("time.justNow");
	}
	const timestamp = new Date(isoDate).getTime();
	if (!Number.isFinite(timestamp)) {
		return translate("time.justNow");
	}
	const now = options.now instanceof Date ? options.now.getTime() : (options.now ?? Date.now());
	const diffMs = now - timestamp;
	if (diffMs <= 0) {
		return translate("time.justNow");
	}
	const diffMinutes = Math.floor(diffMs / 60_000);
	const diffHours = Math.floor(diffMinutes / 60);
	if (diffMinutes < 1) {
		return translate("time.justNow");
	}
	if (diffMinutes < 60) {
		return translate("time.minutesAgo", { n: diffMinutes });
	}
	if (diffHours < 24) {
		return translate("time.hoursAgo", { n: diffHours });
	}
	return translate("time.daysAgo", { n: Math.floor(diffHours / 24) });
}

export function formatTokenCount(totalTokens: number, locale = "en-US"): string {
	return `${formatCompactTokenCount(totalTokens, { locale })} tok`;
}

export function formatCompactTokenCount(
	totalTokens: number,
	{ style = "standard", locale = "en-US" }: {
		style?: "standard" | "desktop-compaction" | "mobile-compaction";
		locale?: string;
	} = {},
): string {
	const tokens = style === "standard" ? Math.max(0, Math.trunc(totalTokens)) : totalTokens;
	if (tokens < 1_000) {
		return style === "standard" ? tokens.toLocaleString(locale) : String(tokens);
	}
	if (tokens < 1_000_000) {
		const digits = style === "mobile-compaction" && tokens >= 10_000 ? 0 : 1;
		const thousands = (tokens / 1_000).toFixed(digits);
		// Carry after rounding so each style keeps its own rollover point.
		if (Number(thousands) < 1_000) {
			return style === "standard" ? `${stripTrailingZero(thousands)}K` : `${thousands}k`;
		}
	}
	if (tokens < 1_000_000_000) {
		const millions = (tokens / 1_000_000).toFixed(1);
		if (Number(millions) < 1_000) {
			return `${stripTrailingZero(millions)}M`;
		}
	}
	return `${stripTrailingZero((tokens / 1_000_000_000).toFixed(1))}B`;
}

function stripTrailingZero(value: string): string {
	return value.replace(/\.0$/, "");
}

/**
 * A session branch as people read it: the topic after the `ao/<session>/`
 * namespace, which only ties the PR to its session. A bare `root` branch has
 * no topic, so the session's own name stands in for it. Other branches are
 * returned unchanged.
 */
export function branchTopic(name: string): string {
	const match = /^ao\/([^/]+)\/(.+)$/.exec(name);
	if (!match) return name;
	return match[2] === "root" ? match[1] : match[2];
}

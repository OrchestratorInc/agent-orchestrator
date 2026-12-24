// Which locale the phone's recogniser listens for.

export type LocaleResolutionSource = "shared" | "shared-region" | "device" | "device-region" | "fallback";

export type LocaleResolution = {
	locale: string;
	source: LocaleResolutionSource;
};

/**
 * Locales phone recognisers commonly take, for a phone that does not list its
 * own: Android 12 and below, one without on-device recognition, or a failed
 * lookup. Asking for one of these beats listening for English regardless.
 */
export const COMMON_LOCALES: readonly string[] = [
	"af-ZA", "am-ET", "ar-AE", "ar-EG", "ar-SA", "az-AZ", "bg-BG", "bn-BD", "bn-IN", "bs-BA", "ca-ES", "cs-CZ", "da-DK",
	"de-AT", "de-CH", "de-DE", "el-GR", "en-AU", "en-CA", "en-GB", "en-GH", "en-HK", "en-IE", "en-IN", "en-KE", "en-NG",
	"en-NZ", "en-PH", "en-PK", "en-SG", "en-TZ", "en-US", "en-ZA", "es-AR", "es-BO", "es-CL", "es-CO", "es-CR", "es-DO",
	"es-EC", "es-ES", "es-GT", "es-HN", "es-MX", "es-NI", "es-PA", "es-PE", "es-PR", "es-PY", "es-SV", "es-US", "es-UY",
	"es-VE", "et-EE", "eu-ES", "fa-IR", "fi-FI", "fil-PH", "fr-BE", "fr-CA", "fr-CH", "fr-FR", "gl-ES", "gu-IN", "he-IL",
	"hi-IN", "hr-HR", "hu-HU", "hy-AM", "id-ID", "is-IS", "it-CH", "it-IT", "ja-JP", "jv-ID", "ka-GE", "kk-KZ", "km-KH",
	"kn-IN", "ko-KR", "lo-LA", "lt-LT", "lv-LV", "mk-MK", "ml-IN", "mn-MN", "mr-IN", "ms-MY", "my-MM", "nb-NO", "ne-NP",
	"nl-BE", "nl-NL", "pa-IN", "pl-PL", "pt-BR", "pt-PT", "ro-RO", "ru-RU", "si-LK", "sk-SK", "sl-SI", "sq-AL", "sr-RS",
	"su-ID", "sv-SE", "sw-KE", "sw-TZ", "ta-IN", "te-IN", "th-TH", "tr-TR", "uk-UA", "ur-IN", "ur-PK", "uz-UZ", "vi-VN",
	"yue-HK", "zh-CN", "zh-TW", "zu-ZA",
];

// The same language under the codes desktop's models, iOS and Android use.
const LANGUAGE_ALIASES: Record<string, string> = { cmn: "zh", in: "id", iw: "he", jw: "jv", no: "nb", tl: "fil" };

// Where a language is taken to be spoken when neither the choice nor the phone
// says. One missing here is most at home in the region of the same name (de-DE).
const DEFAULT_REGIONS: Record<string, string> = {
	ar: "sa", bn: "bd", en: "us", ms: "my", pt: "br", sw: "ke", ta: "in", ur: "pk", zh: "cn",
};

const LATIN_AMERICA = new Set("ar bo cl co cr cu do ec gt hn mx ni pa pe pr py sv uy ve".split(" "));

type LocaleParts = { language: string; script?: string; region?: string; rest: string[] };

const normalize = (tag: string) => tag.trim().replace(/_/g, "-").toLowerCase();

function parse(tag: string): LocaleParts {
	const [language = "", ...subtags] = normalize(tag).split("-");
	const parts: LocaleParts = { language: LANGUAGE_ALIASES[language] ?? language, rest: [] };
	for (const subtag of subtags) {
		if (!parts.script && !parts.region && /^[a-z]{4}$/.test(subtag)) parts.script = subtag;
		else if (!parts.region && /^([a-z]{2}|\d{3})$/.test(subtag)) parts.region = subtag;
		else parts.rest.push(subtag);
	}
	return parts;
}

function defaultRegions({ language, script }: LocaleParts, spokenIn: string | undefined): string[] {
	if (language === "zh" && script === "hant") return ["tw", "hk"];
	if (language === "es" && spokenIn && LATIN_AMERICA.has(spokenIn)) return ["419", "mx", "us", "es"];
	return [DEFAULT_REGIONS[language] ?? language];
}

/** `wanted` itself, or the closest region of its language. */
function match(wanted: string, supported: readonly string[], phoneRegion?: string): { locale: string; exact: boolean } | null {
	const literal = supported.find((locale) => normalize(locale) === normalize(wanted));
	if (literal) return { locale: literal, exact: true };
	const want = parse(wanted);
	const sameLanguage = supported.filter((locale) => parse(locale).language === want.language);
	const spokenIn = (region: string | undefined) => (region ? sameLanguage.find((locale) => parse(locale).region === region) : undefined);
	const exact = spokenIn(want.region);
	if (exact) return { locale: exact, exact: true };
	const nearby = [phoneRegion, ...defaultRegions(want, want.region ?? phoneRegion)];
	const closest = nearby.map(spokenIn).find((locale) => locale !== undefined) ?? sameLanguage[0];
	return closest ? { locale: closest, exact: false } : null;
}

/**
 * The recogniser locale for the chosen language, else for the first of the
 * phone's own the recogniser takes. An empty `supportedLocales` means the phone
 * did not say what it takes, not that it takes nothing.
 */
export function resolveRecognitionLocale(
	preferred: string | null | undefined,
	supportedLocales: readonly string[],
	deviceLocales: readonly string[],
): LocaleResolution {
	const known = supportedLocales.length > 0;
	const supported = known ? supportedLocales : COMMON_LOCALES;
	if (preferred) {
		const shared = match(preferred, supported, parse(deviceLocales[0]).region);
		if (shared) return { locale: shared.locale, source: shared.exact ? "shared" : "shared-region" };
		if (!known) return { locale: preferred, source: "shared" };
	}
	const matches = deviceLocales.flatMap((locale) => match(locale, supported) ?? []);
	const closest = matches[0];
	if (closest) {
		// "en-DE" then "en-GB" is an iPhone in British English in Germany.
		const { language } = parse(closest.locale);
		const exact = matches.find((device) => device.exact && parse(device.locale).language === language);
		return exact ? { locale: exact.locale, source: "device" } : { locale: closest.locale, source: "device-region" };
	}
	return known ? { locale: "en-US", source: "fallback" } : { locale: deviceLocales[0], source: "device" };
}

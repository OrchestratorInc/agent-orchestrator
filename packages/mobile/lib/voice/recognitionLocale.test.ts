import { describe, expect, it } from "vitest";
import { resolveRecognitionLocale } from "./recognitionLocale";

// SFSpeechRecognizer.supportedLocales(), sorted the way the library returns it.
const IOS_LOCALES = [
	"ar-SA", "ca-ES", "cs-CZ", "da-DK", "de-AT", "de-CH", "de-DE", "el-GR", "en-AE", "en-AU", "en-CA", "en-GB", "en-ID", "en-IE",
	"en-IN", "en-NZ", "en-PH", "en-SA", "en-SG", "en-US", "en-ZA", "es-419", "es-CL", "es-CO", "es-ES", "es-MX", "es-US", "fi-FI",
	"fr-BE", "fr-CA", "fr-CH", "fr-FR", "he-IL", "hi-IN", "hi-IN-translit", "hr-HR", "hu-HU", "id-ID", "it-CH", "it-IT", "ja-JP",
	"ko-KR", "ms-MY", "nb-NO", "nl-BE", "nl-NL", "pl-PL", "pt-BR", "pt-PT", "ro-RO", "ru-RU", "sk-SK", "sv-SE", "th-TH", "tr-TR",
	"uk-UA", "vi-VN", "wuu-CN", "yue-CN", "zh-CN", "zh-HK", "zh-TW",
];

describe("resolveRecognitionLocale", () => {
	it.each([
		// A bare language, as desktop saves it: its own default region.
		["de", "en-US", "de-DE", "shared-region"],
		["en", "it-IT", "en-US", "shared-region"],
		["fr", "en-US", "fr-FR", "shared-region"],
		["it", "en-GB", "it-IT", "shared-region"],
		["nl", "en-US", "nl-NL", "shared-region"],
		["pt", "en-US", "pt-BR", "shared-region"],
		["es", "en-GB", "es-ES", "shared-region"],
		["zh", "en-US", "zh-CN", "shared-region"],
		// The phone's region first. An English-only app is told "en-AT" by an Austrian iPhone.
		["en", "en-GB", "en-GB", "shared-region"],
		["de", "de-AT", "de-AT", "shared-region"],
		["de", "en-AT", "de-AT", "shared-region"],
		["de", "en-DE", "de-DE", "shared-region"],
		["fr", "fr-CA", "fr-CA", "shared-region"],
		["es", "en-PE", "es-419", "shared-region"],
		// A full locale: itself, else the closest.
		["it-CH", "en-US", "it-CH", "shared"],
		["it_IT", "en-US", "it-IT", "shared"],
		["de-LU", "en-US", "de-DE", "shared-region"],
		["zh-Hant", "en-US", "zh-TW", "shared-region"],
		["hi-IN-translit", "en-US", "hi-IN-translit", "shared"],
		["hi", "en-US", "hi-IN", "shared-region"],
		// The code desktop's models use for Norwegian.
		["no", "en-US", "nb-NO", "shared-region"],
		// None chosen, or one the phone lacks: the phone's own.
		[null, "de-CH", "de-CH", "device"],
		[null, "en-DE", "en-US", "device-region"],
		["sw", "en-GB", "en-GB", "device"],
		["sw", "sq-AL", "en-US", "fallback"],
	])("listens for %s on an iPhone set to %s as %s", (preferred, phone, locale, source) => {
		expect(resolveRecognitionLocale(preferred, IOS_LOCALES, [phone])).toEqual({ locale, source });
	});

	it("matches Android's codes for Chinese and Hebrew", () => {
		const android = ["cmn-Hans-CN", "cmn-Hant-TW", "en-US", "iw-IL"];
		expect(resolveRecognitionLocale("zh", android, ["en-US"]).locale).toBe("cmn-Hans-CN");
		expect(resolveRecognitionLocale(null, android, ["zh-Hant-TW"]).locale).toBe("cmn-Hant-TW");
		expect(resolveRecognitionLocale("he", android, ["en-US"]).locale).toBe("iw-IL");
	});

	it.each([
		["de", "en-US", "de-DE", "shared-region"],
		["it-IT", "en-US", "it-IT", "shared"],
		["br", "en-US", "br", "shared"],
		[null, "de-AT", "de-AT", "device"],
		[null, "be-BY", "be-BY", "device"],
		// Not a locale recognisers take, so asking for it as is would fail.
		[null, "en-DE", "en-US", "device-region"],
	])("takes an empty list as unknown: %s on a phone set to %s is %s", (preferred, phone, locale, source) => {
		expect(resolveRecognitionLocale(preferred, [], [phone])).toEqual({ locale, source });
	});
});

import {
	AVAudioSessionCategory,
	AVAudioSessionCategoryOptions,
	AVAudioSessionMode,
	ExpoSpeechRecognitionModule,
} from "expo-speech-recognition";
import { Platform } from "react-native";
import type { VoiceCallbacks, VoiceMode, VoiceProvider } from "./types";

// On-device speech recognition: iOS SFSpeechRecognizer, Android SpeechRecognizer.
// Chosen over a cloud recogniser because it is free, private, needs no API key
// and carries no per-minute cost — dictation is the kind of thing people leave
// on, and a metered one would be quietly expensive.

// Bias the recogniser toward words that show up constantly in agent prompts and
// would otherwise come back mangled ("get" for "git", "MPM" for "npm"). iOS maps
// this to SFSpeechRecognitionRequest.contextualStrings, Android to
// EXTRA_BIASING_STRINGS. Same trick Claude Code applies to its own dictation.
const CODING_VOCABULARY = [
	"git",
	"npm",
	"repo",
	"commit",
	"rebase",
	"branch",
	"merge",
	"PR",
	"diff",
	"refactor",
	"TypeScript",
	"JavaScript",
	"Go",
	"React",
	"Expo",
	"JSON",
	"API",
	"CLI",
	"daemon",
	"worktree",
	"regex",
	"localhost",
	"stack trace",
	"lint",
	"typecheck",
];

// How long stop() waits for the recogniser's `end` event before delivering the
// transcript anyway. Generous: `end` normally arrives in well under a second, and
// firing early would cut off a final result still in flight.
const STOP_GRACE_MS = 4000;

// How often the recogniser reports the input level while capturing.
const LEVEL_INTERVAL_MS = 80;

/** The recogniser's -2 to 10 input meter as 0 (inaudible) to 1. */
export function voiceLevel(value: number): number {
	return Math.min(1, Math.max(0, value / 10));
}

// Recognition accuracy drops sharply when the locale doesn't match the speaker's
// accent - "en-US" applied to an en-IN or en-GB speaker mishears steadily rather
// than failing outright, which reads as "it just transcribes the wrong words".
// So resolve the device's own locale against what the recogniser actually
// supports, and fall back to the same language in another region before giving up
// on en-US.
let resolvedLang: string | null = null;
let sharedPreferredLang: string | null = null;
let cachedSupportedLocales: string[] | null = null;
let lastResolutionSource: LocaleResolutionSource = "fallback";

export type LocaleResolutionSource = "shared" | "shared-region" | "device" | "device-region" | "fallback";

export type LocaleResolution = {
	locale: string;
	source: LocaleResolutionSource;
};

const normalizeLocale = (s: string) => s.replace(/_/g, "-").toLowerCase();

function matchLocale(want: string, supportedLocales: readonly string[]): { exact?: string; sameLanguage?: string } {
	const target = normalizeLocale(want);
	if (!target || target === "system") return {};
	const exact = supportedLocales.find((l) => normalizeLocale(l) === target);
	if (exact) return { exact };
	const language = target.split("-")[0];
	const sameLanguage = supportedLocales.find((l) => normalizeLocale(l).split("-")[0] === language);
	return sameLanguage ? { sameLanguage } : {};
}

export function resolveRecognitionLocale(
	preferred: string | null | undefined,
	supportedLocales: readonly string[],
	deviceLocale: string,
): LocaleResolution {
	const device = matchLocale(deviceLocale, supportedLocales);
	if (preferred) {
		const matched = matchLocale(preferred, supportedLocales);
		if (matched.exact) return { locale: matched.exact, source: "shared" };
		const target = normalizeLocale(preferred);
		if (matched.sameLanguage && device.exact && normalizeLocale(device.exact).split("-")[0] === target) {
			return { locale: device.exact, source: "shared-region" };
		}
		if (matched.sameLanguage) return { locale: matched.sameLanguage, source: "shared-region" };
	}
	if (device.exact) return { locale: device.exact, source: "device" };
	if (device.sameLanguage) return { locale: device.sameLanguage, source: "device-region" };
	return { locale: "en-US", source: "fallback" };
}

function currentDeviceLocale(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
	} catch {
		return "en-US";
	}
}

export function getSharedDictationLanguage(): string | null {
	return sharedPreferredLang;
}

export function getResolvedLocaleInfo(): LocaleResolution | null {
	if (!resolvedLang) return null;
	return { locale: resolvedLang, source: lastResolutionSource };
}

export function getCachedSupportedLocales(): readonly string[] {
	return cachedSupportedLocales ?? [];
}

export function setSharedDictationLanguage(language: string | null): void {
	const trimmed = language?.trim();
	const next = !trimmed || trimmed.toLowerCase() === "system" ? null : trimmed;
	sharedPreferredLang = next;
	if (cachedSupportedLocales) {
		const resolved = resolveRecognitionLocale(sharedPreferredLang, cachedSupportedLocales, currentDeviceLocale());
		resolvedLang = resolved.locale;
		lastResolutionSource = resolved.source;
		return;
	}
	resolvedLang = null;
	void resolveLang();
}

export async function loadSupportedRecognitionLocales(): Promise<string[]> {
	try {
		const { locales } = await ExpoSpeechRecognitionModule.getSupportedLocales({});
		cachedSupportedLocales = locales;
		const resolved = resolveRecognitionLocale(sharedPreferredLang, locales, currentDeviceLocale());
		resolvedLang = resolved.locale;
		lastResolutionSource = resolved.source;
		return locales;
	} catch {
		return cachedSupportedLocales ?? [];
	}
}

async function resolveLang(): Promise<string> {
	if (resolvedLang) return resolvedLang;

	const device = currentDeviceLocale();
	try {
		const locales = cachedSupportedLocales ?? (await ExpoSpeechRecognitionModule.getSupportedLocales({})).locales;
		cachedSupportedLocales = locales;
		const resolved = resolveRecognitionLocale(sharedPreferredLang, locales, device);
		lastResolutionSource = resolved.source;
		return (resolvedLang = resolved.locale);
	} catch {
		// Locale enumeration is best-effort; en-US is the safe fallback.
	}

	lastResolutionSource = "fallback";
	return (resolvedLang = "en-US");
}

// LAST-RESORT segment detection, for a recognition service that emits neither a
// final result nor `speechstart` at a boundary. The real boundaries come from
// those two events; this only catches a partial that has obviously rolled over
// without one.
//
// Within a segment, successive partials restate the whole segment: they grow, and
// revise words in place ("add a test" -> "add a test for" -> "add attest for").
// They therefore keep sharing an opening. A partial that shares none belongs to a
// new segment, so the previous one is finished and must be banked.
function isSameSegment(prev: string, next: string): boolean {
	if (!prev.trim()) return true;
	const a = prev.trim().toLowerCase();
	const b = next.trim().toLowerCase();
	// Plain growth, or a revision that shortened the text.
	if (b.startsWith(a) || a.startsWith(b)) return true;
	// A revision can rewrite words the recogniser already emitted ("a test" ->
	// "attest"), so a character prefix is too brittle. But it still opens on the
	// same word and does not get shorter. A new segment after a pause starts fresh
	// and short, so this separates them without being fooled by re-transcription.
	const firstWord = (s: string) => s.slice(0, s.indexOf(" ") === -1 ? s.length : s.indexOf(" "));
	return firstWord(a) === firstWord(b) && b.length >= a.length;
}

// Chinese, Japanese and Thai write no spaces, so each character counts as a word.
const wordsOf = (text: string) => text
	.toLowerCase()
	.replace(/[^\p{L}\p{M}\p{N}\s]/gu, "")
	.replace(/[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/g, " $& ")
	.split(/\s+/)
	.filter(Boolean);

/** Whether `next` opens by saying `previous` again, in order, give or take one word in five. */
function restates(previous: string[], next: string[]): boolean {
	const allowed = previous.length * 0.2;
	if (next.length < previous.length - allowed) return false;
	let row = [0, ...next.map((_, i) => i + 1)];
	previous.forEach((word, i) => {
		const above = row;
		row = [i + 1];
		next.forEach((other, j) => row.push(Math.min(above[j + 1] + 1, row[j] + 1, above[j] + (word === other ? 0 : 1))));
	});
	return row.some((edits) => edits <= allowed);
}

/** Whether an iOS result opens a new phrase instead of revising the one before it. A finished
 * phrase is only ever tidied; an unfinished one can still change completely ("Cell" -> "So I"),
 * so there a new phrase shows only as a result that starts over shorter. */
function startsNewPhrase(previous: string[], next: string[], previousEnded: boolean): boolean {
	if (previousEnded) return !restates(previous, next);
	if (next.length > 1 && next.every((word, i) => word === previous[i])) return false;
	if (previous.length >= 4 && next.length * 2 < previous.length) return true;
	return next.length < previous.length && next[0]?.[0] !== previous[0]?.[0] && !next.some((word) => previous.includes(word));
}

// A "no speech" error is what you get from a mis-tap or a silent room. It is the
// expected outcome of a stray press, not a fault worth showing a banner for.
const SILENT_ERRORS = new Set(["no-speech", "aborted", "speech-timeout"]);

const ERROR_MESSAGES: Record<string, string> = {
	"not-allowed": "Microphone or speech permission was denied. Enable it in Settings to dictate.",
	"service-not-allowed": "Speech recognition is unavailable on this device.",
	"language-not-supported": "Speech recognition is not available for this language.",
	network: "Speech recognition needs a network connection and could not reach it.",
	"audio-capture": "Couldn't capture audio from the microphone.",
	interrupted: "Recording was interrupted.",
	busy: "The speech recogniser is busy. Try again in a moment.",
};

// Process-wide singleton. The provider caches the permission grant, and the
// native module caches the SFSpeechRecognizer across starts — both of which are
// wasted if a new provider appears every time a terminal screen mounts. Recording
// state lives inside one provider, and only one recording can run at a time
// anyway, so sharing is safe.
let shared: VoiceProvider | null = null;

export function getDeviceVoiceProvider(): VoiceProvider {
	shared ??= createDeviceVoiceProvider();
	return shared;
}

export function createDeviceVoiceProvider(): VoiceProvider {
	// Kick locale resolution off now rather than on the first press: warm-up is
	// already the sore point, and this must not add to it. If it hasn't finished by
	// the time the user speaks, start() falls back to en-US for that one phrase.
	void resolveLang();

	// Everything about one recording lives in a single object, so ending a
	// recording is "drop the session" rather than "reset five variables". A stale
	// event that somehow outlives its subscriptions finds `session` null and is
	// ignored, and there is no window where half the state has been cleared.
	type Session = {
		cb: VoiceCallbacks;
		subscriptions: { remove(): void }[];
		// Continuous recognition is SEGMENTED on Android: each pause closes a segment
		// with its own `isFinal` result, and the next segment starts from scratch
		// rather than restating what came before. So finished segments must be kept
		// and joined - treating any single result as "the transcript" silently drops
		// everything the user said after their first pause.
		finalized: string[];
		// The in-flight segment, replaced as it firms up (partials restate the whole
		// current segment, they are not deltas).
		partial: string;
		// iOS: the last result was a final, so the next may open a new phrase.
		phraseEnded: boolean;
		// Set by stop(); fires only if `end` never arrives. See stop().
		settleTimer?: ReturnType<typeof setTimeout>;
	};
	let session: Session | null = null;
	let startGeneration = 0;
	// Sticky once granted. Permission can only be revoked from Settings, which
	// restarts the app, so caching it for the process lifetime is safe.
	let granted = false;

	// Everything heard so far: completed segments plus the one in progress.
	function transcriptOf(s: Session): string {
		return [...s.finalized, s.partial].filter(Boolean).join(" ").trim();
	}

	function close(): VoiceCallbacks | null {
		if (!session) return null;
		const { cb, subscriptions, settleTimer } = session;
		session = null;
		if (settleTimer) clearTimeout(settleTimer);
		for (const sub of subscriptions) sub.remove();
		return cb;
	}

	// Ends the recording exactly once. Driven by `end` — documented as always the
	// last event, including after errors — rather than by a final result, because
	// in continuous mode a final result means "segment done", not "recording done".
	// Always reports through onFinal; an empty string is a legitimate result
	// meaning "nothing was said", which the caller treats as a no-op, not an error.
	function settle() {
		if (!session) return;
		const text = transcriptOf(session);
		const cb = close();
		cb?.onFinal(text);
	}

	function fail(message: string) {
		const cb = close();
		cb?.onError(message);
	}

	// Drop listeners before aborting so the resulting "aborted" error event can't
	// settle a session the caller has already walked away from.
	function abortSession() {
		close();
		try {
			ExpoSpeechRecognitionModule.abort();
		} catch {
			// Nothing was running.
		}
	}

	return {
		id: "device",

		language() {
			return resolvedLang;
		},

		available() {
			try {
				return ExpoSpeechRecognitionModule.isRecognitionAvailable();
			} catch {
				// Module missing entirely (e.g. a build that skipped prebuild).
				return false;
			}
		},

		async requestPermission() {
			// Every press goes through here, and this sits directly in front of the
			// microphone starting — so once permission is known to be granted, skip the
			// native round-trip entirely. Re-asking each time delayed the start of
			// recording enough to swallow the first words of a short phrase.
			if (granted) return true;
			try {
				const existing = await ExpoSpeechRecognitionModule.getPermissionsAsync();
				if (existing.granted) {
					granted = true;
					return true;
				}
				const res = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
				granted = res.granted;
				return res.granted;
			} catch {
				return false;
			}
		},

		async checkPermission() {
			if (granted) return true;
			try {
				granted = (await ExpoSpeechRecognitionModule.getPermissionsAsync()).granted;
				return granted;
			} catch {
				return false;
			}
		},

		async start(cb, opts) {
			const generation = ++startGeneration;
			if (!resolvedLang) {
				await resolveLang();
			}
			if (generation !== startGeneration) return;
			const longForm = opts?.mode === "latched";
			// A previous recording that never settled must not leak its listeners.
			// When there is no live session the native side is already stopped (every
			// settle path follows a native end/error), so don't abort for nothing.
			if (session) abortSession();
			const current: Session = { cb, subscriptions: [], finalized: [], partial: "", phraseEnded: false };
			session = current;

			current.subscriptions.push(
				// iOS reports a phrase that ends with an empty result this way.
				ExpoSpeechRecognitionModule.addListener("nomatch", () => { current.phraseEnded = true; }),
				ExpoSpeechRecognitionModule.addListener("result", (e) => {
					if (session !== current) return;
					const transcript = e.results?.[0]?.transcript ?? "";

					// iOS restates the phrase in progress in every result, a final included,
					// and starts from scratch only after a final (at a pause, since iOS 18)
					// or when the task restarts. So a result is joined onto the earlier
					// ones only at such a boundary; anywhere else it replaces them.
					if (Platform.OS === "ios") {
						const next = transcript.trim();
						if (!next) return;
						const nextWords = wordsOf(next);
						if (current.finalized.length && restates(wordsOf(transcriptOf(current)), nextWords)) {
							current.finalized = [];
						} else if (current.partial && startsNewPhrase(wordsOf(current.partial), nextWords, current.phraseEnded)) {
							current.finalized.push(current.partial);
						}
						current.partial = next;
						current.phraseEnded = e.isFinal;
						cb.onPartial(transcriptOf(current));
						return;
					}

					if (e.isFinal) {
						// A closed segment, NOT the end of the recording. Bank it and wait —
						// the user is still holding the key and may keep talking. The final
						// supersedes the partial it was built from, so the partial is
						// dropped rather than banked alongside it.
						if (transcript.trim()) current.finalized.push(transcript.trim());
						current.partial = "";
					} else {
						// Normally `speechstart` has already banked the previous segment by
						// now. This only fires if the service announced no boundary at all.
						if (!isSameSegment(current.partial, transcript) && current.partial.trim()) {
							current.finalized.push(current.partial.trim());
						}
						current.partial = transcript;
					}
					cb.onPartial(transcriptOf(current));
				}),
			);

			current.subscriptions.push(
				// The authoritative segment boundary on Android, and the reason its
				// transcripts can now match iOS's.
				//
				// iOS runs ONE recognition task over the whole stream, so each result
				// restates everything said so far - pauses included. Android's
				// SpeechRecognizer is built for a single utterance, so it emits a
				// sequence of independent chunks that have to be stitched.
				// `onBeginningOfSpeech` fires at the start of each new utterance, so
				// anything still held as a partial belongs to the previous one.
				//
				// iOS is excluded deliberately: it fires `speechstart` once after a
				// result, and its partials are cumulative, so banking there would
				// duplicate the text rather than segment it.
				ExpoSpeechRecognitionModule.addListener("speechstart", () => {
					if (session !== current || Platform.OS !== "android") return;
					if (current.partial.trim()) {
						current.finalized.push(current.partial.trim());
						current.partial = "";
					}
				}),
			);

			current.subscriptions.push(
				ExpoSpeechRecognitionModule.addListener("start", () => {
					// The recogniser is live. Until this fires the microphone is still
					// warming up and speech is dropped on the floor, so this is the only
					// honest moment to prompt the user to talk.
					if (session === current) cb.onReady();
				}),
			);

			current.subscriptions.push(
				// The input meter, for the composer's waveform. The recogniser reports
				// -2 to 10, anything below 0 inaudible.
				ExpoSpeechRecognitionModule.addListener("volumechange", (e) => {
					if (session === current) cb.onLevel?.(voiceLevel(e.value));
				}),
			);

			current.subscriptions.push(
				ExpoSpeechRecognitionModule.addListener("error", (e) => {
					if (session !== current) return;
					// Silence, a stray tap, or a deliberate abort is not a fault. Settle
					// normally so anything already transcribed survives.
					if (SILENT_ERRORS.has(e.error)) settle();
					else fail(ERROR_MESSAGES[e.error] ?? e.message ?? "Speech recognition failed.");
				}),
			);

			current.subscriptions.push(
				ExpoSpeechRecognitionModule.addListener("end", () => {
					// `end` is the only reliable "the recording is over" signal: it is
					// documented as always the last event dispatched, including after an
					// error, and unlike a final result it never also means "segment
					// boundary". This is what settles a normal recording.
					if (session === current) settle();
				}),
			);

			try {
				ExpoSpeechRecognitionModule.start({
					// Synchronous read of the pre-resolved value - awaiting here would add
					// to the warm-up the user is already waiting through.
					lang: resolvedLang ?? "en-US",
					interimResults: true,
					// Push-to-talk: the user's finger decides when the phrase ends, not a
					// silence timer. Unsupported on Android 12 and below, where it falls
					// back to auto-stop — still correct, just less forgiving of a pause.
					continuous: true,
					addsPunctuation: true,
					contextualStrings: CODING_VOCABULARY,
					// Often enough for the waveform to follow speech, rarely enough to
					// stay off the bridge's back.
					volumeChangeEventOptions: { enabled: true, intervalMillis: LEVEL_INTERVAL_MS },
					// The audio session is the warm-up: measured at ~1.1s, dominated by
					// Bluetooth HFP route negotiation and configuring an output path.
					// That cost is intolerable before a three-second phrase and irrelevant
					// before a sixty-second one, so the two modes buy different sessions.
					// It cannot be changed mid-recording - iOS would need a teardown and
					// re-activation - which is why the mode is fixed at start.
					iosCategory: longForm
						? {
								// Hands-free dictation: worth the slower activation to let a
								// Bluetooth headset mic carry a long prompt.
								category: AVAudioSessionCategory.playAndRecord,
								categoryOptions: [
									AVAudioSessionCategoryOptions.allowBluetooth,
									AVAudioSessionCategoryOptions.defaultToSpeaker,
								],
								mode: AVAudioSessionMode.measurement,
							}
						: {
								// Push-to-talk: cheapest session that can capture. Built-in mic
								// only, no route negotiation, no output path.
								category: AVAudioSessionCategory.record,
								categoryOptions: [],
								mode: AVAudioSessionMode.default,
							},
					androidIntentOptions: {
						// Thinking mid-sentence is normal when dictating a prompt. Android's
						// default silence timeout is short enough to end the session while
						// the user is still holding the key, so widen it and let the finger
						// decide instead.
						EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS: 10000,
						EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS: 10000,
					},
				});
			} catch (e) {
				fail(e instanceof Error ? e.message : "Couldn't start the microphone.");
			}
		},

		stop() {
			const current = session;
			try {
				ExpoSpeechRecognitionModule.stop();
			} catch {
				// Already stopped; the `end` listener settles us.
			}
			if (!current) return;
			// Watchdog. `end` normally lands within a few hundred ms of stop() and is
			// what delivers the transcript. If the recogniser dies without emitting it
			// the UI would sit in "recording" forever with the words stranded — the
			// "it recorded but nothing happened" failure. Settle with what we heard.
			current.settleTimer = setTimeout(() => {
				if (session === current) settle();
			}, STOP_GRACE_MS);
		},

		abort() {
			startGeneration++;
			abortSession();
		},
	};
}

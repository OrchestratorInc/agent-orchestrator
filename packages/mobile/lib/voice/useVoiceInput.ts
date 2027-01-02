import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { AppState, Linking } from "react-native";
import { haptics } from "../haptics";
import { getVoiceProvider } from "./desktopProvider";
import type { VoiceMode, VoiceProvider, VoiceState } from "./types";

// Dictation, decoupled from any screen. Owns permission, the recording
// lifecycle, the live partial transcript and input level, and the gestures that
// start and finish a recording; knows nothing about terminals, sessions, or how
// the text is eventually sent. Every mic in the app is a tap toggle now
// (`toggleLatched`); `pressIn`/`pressOut` keep the older hold and double-tap.

// A press shorter than this was a tap, not a hold.
const TAP_MS = 250;
// How long after a tap a second tap still counts as a double-tap.
const DOUBLE_TAP_MS = 300;
// Keep-awake tag held while the mic is open. Tagged so dictation releases only
// its own hold, never one another screen took.
const KEEP_AWAKE_TAG = "dictation";
// Breathing room between aborting the tap's recording and starting the latched
// one, so the native recogniser isn't still tearing down and reporting "busy".
// Only ever paid on the double-tap path, which is not latency-sensitive.
const RESTART_DELAY_MS = 120;
// How long the "microphone is off" notice stays up. It says so once and then
// gets out of the way; the crossed-out mic keeps saying it after that.
export const DENIED_NOTICE_MS = 5000;
export const DENIED_MESSAGE = "Microphone access is off. Tap the mic to turn it on in Settings.";

function inProgress(state: VoiceState): boolean {
	return state === "starting" || state === "recording" || state === "transcribing";
}

export type UseVoiceInput = {
	state: VoiceState;
	/** Which gesture started the current recording. */
	mode: VoiceMode;
	/** Live text while recording. Empty otherwise. */
	partial: string;
	/**
	 * Last failure, or null. Cleared on the next recording. The denied-permission
	 * notice also clears itself after `DENIED_NOTICE_MS`.
	 */
	error: string | null;
	/** Finger down on the mic key. While permission is still denied, opens Settings instead. */
	pressIn(): void;
	/** Finger up off the mic key. */
	pressOut(): void;
	/**
	 * Starts hands-free dictation, or finishes it when it is already running:
	 * what a tap on the mic does, and a screen reader's activation. While the
	 * text is still on its way it cancels the dictation instead. While
	 * permission is still denied it opens the app's page in Settings instead.
	 */
	toggleLatched(): void;
	/**
	 * Listens to the input level, 0 to 1, while the mic captures; returns the
	 * unsubscribe. Not state: it changes several times a second, and only the
	 * waveform drawing it should redraw, not the composer holding the hook.
	 */
	subscribeLevel(listener: (level: number) => void): () => void;
};

export function useVoiceInput({
	onTranscript,
	provider,
}: {
	onTranscript: (text: string) => void;
	/** Injectable for tests; defaults to the paired desktop's engine, then the phone's recogniser. */
	provider?: VoiceProvider;
}): UseVoiceInput {
	const device = useMemo(() => provider ?? getVoiceProvider(), [provider]);

	const [state, setState] = useState<VoiceState>("idle");
	const [mode, setMode] = useState<VoiceMode>("push");
	const [partial, setPartial] = useState("");
	const [error, setError] = useState<string | null>(null);

	// Gesture bookkeeping. All refs: these are read and written inside touch
	// handlers and timers that resolve far faster than React re-renders.
	const modeRef = useRef<VoiceMode>("push");
	const pressStartRef = useRef(0);
	const pressedRef = useRef(false);
	const deniedRetryRef = useRef(0);
	// Non-null while a tap is waiting to see if it becomes a double-tap.
	const tapWindowRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const restartRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// True for the single press that switched us into latched mode, so its own
	// release doesn't immediately stop the recording it just started.
	const startedLatchedRef = useRef(false);
	const transcribingSinceRef = useRef(0);
	const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// Set when a tap on the denied mic sent the user to Settings, so the return
	// to the app can tell them if access is still off. Any other return stays quiet.
	const settingsOpenedRef = useRef(false);

	// The ref is the authoritative phase, not a mirror of `state`. Press-in →
	// permission dialog → press-out all resolve faster than React re-renders, so
	// reading `state` inside those callbacks would see stale values. Always change
	// phase through `setPhase` so the two never diverge.
	const stateRef = useRef<VoiceState>("idle");
	const setPhase = useCallback((next: VoiceState) => {
		stateRef.current = next;
		setState(next);
	}, []);
	const levelListeners = useRef(new Set<(level: number) => void>()).current;
	const emitLevel = useCallback((level: number) => { for (const listener of levelListeners) listener(level); }, [levelListeners]);
	const subscribeLevel = useCallback((listener: (level: number) => void) => {
		levelListeners.add(listener);
		return () => { levelListeners.delete(listener); };
	}, [levelListeners]);
	const onTranscriptRef = useRef(onTranscript);
	onTranscriptRef.current = onTranscript;
	// Guards against a permission dialog resolving after the component unmounted.
	const mountedRef = useRef(true);

	const clearNotice = useCallback(() => {
		if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
		noticeTimerRef.current = null;
		setError((current) => (current === DENIED_MESSAGE ? null : current));
	}, []);
	const showDeniedNotice = useCallback(() => {
		if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
		setError(DENIED_MESSAGE);
		noticeTimerRef.current = setTimeout(clearNotice, DENIED_NOTICE_MS);
	}, [clearNotice]);
	const openSettings = useCallback(() => {
		settingsOpenedRef.current = true;
		clearNotice();
		Linking.openSettings().catch(() => {
			settingsOpenedRef.current = false;
			if (mountedRef.current) showDeniedNotice();
		});
	}, [clearNotice, showDeniedNotice]);

	// A paired desktop can come and go, so availability is re-read between recordings.
	useEffect(() => {
		if (inProgress(state)) return;
		const update = () => {
			if (!device.available()) setPhase("unavailable");
			else if (stateRef.current === "unavailable") setPhase("idle");
		};
		update();
		return device.onAvailabilityChange?.(() => {
			if (inProgress(stateRef.current)) return;
			update();
			if (stateRef.current !== "denied") return;
			void device.checkPermission().then((granted) => {
				if (!granted || !mountedRef.current || stateRef.current !== "denied") return;
				clearNotice();
				setPhase("idle");
			});
		});
	}, [device, state, setPhase, clearNotice]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			// Never leave the microphone open behind a closed screen. This is the
			// guarantee that a latched recording cannot outlive the terminal screen.
			if (tapWindowRef.current) clearTimeout(tapWindowRef.current);
			if (restartRef.current) clearTimeout(restartRef.current);
			if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
			modeRef.current = "push";
			device.abort();
		};
	}, [device]);

	const discard = useCallback(() => {
		device.abort();
		modeRef.current = "push";
		setMode("push");
		setPartial("");
		setPhase("idle");
	}, [device, setPhase]);

	// Backgrounding the app must also close the mic: iOS will interrupt the audio
	// session anyway, and leaving the UI stuck in `recording` is worse than
	// dropping a phrase the user walked away from.
	//
	// Coming back is when a denied mic may have been turned on in Settings, so it
	// checks again (without prompting) and returns to idle if it was.
	useEffect(() => {
		const sub = AppState.addEventListener("change", (next) => {
			if (next === "active") {
				if (stateRef.current !== "denied") return;
				const fromSettings = settingsOpenedRef.current;
				settingsOpenedRef.current = false;
				void device.checkPermission().then((granted) => {
					if (!mountedRef.current || stateRef.current !== "denied") return;
					if (granted) {
						clearNotice();
						setPhase("idle");
					} else if (fromSettings) {
						showDeniedNotice();
					}
				});
				return;
			}
			deniedRetryRef.current++;
			if (inProgress(stateRef.current)) discard();
		});
		return () => sub.remove();
	}, [device, setPhase, clearNotice, showDeniedNotice, discard]);

	// Talking is not touching: the OS idle timer only resets on touch, so without
	// this a hands-free dictation dims and locks the screen at the auto-lock
	// timeout, and the lock backgrounds the app, which aborts the recording above
	// and drops the words. Held until the transcript lands, so the phone sleeps
	// normally again the moment dictation ends. Keyed on `state`, which every
	// exit path (stop, abort, error, backgrounding, unmount) settles through.
	const dictating = inProgress(state);
	useEffect(() => {
		if (!dictating) return;
		activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => {});
		return () => {
			deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
		};
	}, [dictating]);

	const retryDenied = useCallback((start: () => void) => {
		const retry = ++deniedRetryRef.current;
		void device.checkPermission().then((granted) => {
			if (retry !== deniedRetryRef.current || !mountedRef.current || stateRef.current !== "denied") return;
			if (!granted) {
				openSettings();
				return;
			}
			clearNotice();
			setPhase("idle");
			start();
		});
	}, [device, openSettings, clearNotice, setPhase]);

	const beginRecording = useCallback(
		(mode: VoiceMode) => {
		const current = stateRef.current;
		if (current === "unavailable" || inProgress(current)) return;

		modeRef.current = mode;
		setMode(mode);
		if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
		noticeTimerRef.current = null;
		setError(null);
		setPartial("");
		setPhase("starting");

		// Warm-up is the whole complaint ("keep holding..." lasting too long), and it
		// splits into two very different costs: our own permission round-trip, and
		// the native recogniser + audio-session startup. Timing them separately is
		// the only way to know which one to attack.
		const t0 = Date.now();
		let tPermission = 0;

		void (async () => {
			// Asked lazily on first use, so users who never touch the mic never see
			// a permission dialog.
			const granted = await device.requestPermission();
			tPermission = Date.now() - t0;
			if (!mountedRef.current) return;
			if (!granted) {
				setPhase("denied");
				showDeniedNotice();
				return;
			}

			// The finger may have lifted while the dialog was up — don't start a
			// recording nobody is holding.
			if (stateRef.current !== "starting") return;

			await device.start(
				{
				onReady: () => {
					if (__DEV__) {
						const total = Date.now() - t0;
						console.log(
							`[voice] warm-up ${total}ms (permission ${tPermission}ms, recogniser ${total - tPermission}ms) lang=${device.language() ?? "pending"}`,
						);
					}
					if (!mountedRef.current) return;
					// Only now is the microphone actually capturing. A short buzz is the
					// cue to start talking - the user is looking at the terminal, not at
					// the key, so a visual-only change would be missed.
					if (stateRef.current === "starting") {
						setPhase("recording");
						haptics.select();
					}
				},
				onPartial: (text) => {
					if (!mountedRef.current) return;
					setPartial(text);
				},
				onLevel: (level) => {
					if (mountedRef.current && stateRef.current === "recording") emitLevel(level);
				},
				onTranscribing: () => {
					if (!mountedRef.current || stateRef.current !== "recording") return;
					transcribingSinceRef.current = Date.now();
					setPhase("transcribing");
					emitLevel(0);
				},
				onFinal: (text) => {
					modeRef.current = "push";
					if (!mountedRef.current) return;
					setMode("push");
					setPartial("");
					setPhase("idle");
					emitLevel(0);
					// An empty transcript means silence or a stray tap: a no-op, not an
					// error, and nothing should reach the composer.
					if (text) onTranscriptRef.current(text);
				},
				onDenied: () => {
					modeRef.current = "push";
					if (!mountedRef.current) return;
					setMode("push");
					setPartial("");
					setPhase("denied");
					showDeniedNotice();
				},
				onError: (message) => {
					modeRef.current = "push";
					if (!mountedRef.current) return;
					setMode("push");
					setPartial("");
					setPhase("idle");
					emitLevel(0);
					setError(message);
				},
				},
				{ mode },
			);

			// Deliberately does NOT move to "recording" here. start() returning only
			// means the recogniser was asked to start; the mic is still warming up and
			// speech is dropped until the `onReady` callback above fires. Claiming
			// "Listening" at this point is what made short holds lose their first
			// words - the UI invited the user to talk before anything was capturing.
		})();
		},
		[device, emitLevel, setPhase, showDeniedNotice],
	);

	// Ends whatever is running, keeping the transcript.
	const finish = useCallback(() => {
		const current = stateRef.current;
		if (current === "starting") {
			// Released before the recogniser was live — nothing to finalise.
			device.abort();
			setPhase("idle");
			setPartial("");
			return;
		}
		if (current !== "recording") return;
		// The provider moves it on from `recording`, so the UI doesn't flash idle
		// while the final result is still in flight.
		device.stop();
	}, [device, setPhase]);

	const pressIn = useCallback(() => {
		pressedRef.current = true;
		if (stateRef.current === "denied") {
			retryDenied(() => {
				if (!pressedRef.current) return;
				startedLatchedRef.current = false;
				pressStartRef.current = Date.now();
				beginRecording("push");
			});
			return;
		}
		// While latched the key is a stop button — the finger is not holding
		// anything, so a press means "I'm done talking".
		if (modeRef.current === "latched" && stateRef.current !== "idle") {
			startedLatchedRef.current = false;
			finish();
			return;
		}

		// Second tap of a double-tap: go hands-free. This is the only path that gets
		// the Bluetooth-capable audio session, because the session is fixed at start
		// and cannot be upgraded mid-recording.
		if (tapWindowRef.current) {
			clearTimeout(tapWindowRef.current);
			tapWindowRef.current = null;
			// No haptic of its own: the key already tapped for this press, and the
			// mic buzzes again once it is listening.
			startedLatchedRef.current = true;
			// The tap's own recording was aborted a moment ago; give the native
			// recogniser time to finish tearing down before asking it to start again.
			restartRef.current = setTimeout(() => beginRecording("latched"), RESTART_DELAY_MS);
			return;
		}

		// Ordinary press. Start immediately and decide what it *was* on release —
		// waiting to disambiguate would add to a warm-up that is already the sore
		// point, and the overwhelming majority of presses are holds.
		startedLatchedRef.current = false;
		pressStartRef.current = Date.now();
		beginRecording("push");
	}, [beginRecording, finish, retryDenied]);

	const pressOut = useCallback(() => {
		pressedRef.current = false;
		// The press went to Settings; there is no recording to end.
		if (stateRef.current === "denied" || stateRef.current === "transcribing") return;
		// The press that armed latched mode; releasing it must not stop anything.
		if (startedLatchedRef.current) return;
		// Latched recording ignores the finger entirely.
		if (modeRef.current === "latched") return;

		if (Date.now() - pressStartRef.current < TAP_MS) {
			// A tap, not a hold. Throw away the sliver of audio and wait to see
			// whether a second tap follows.
			device.abort();
			setPhase("idle");
			setPartial("");
			tapWindowRef.current = setTimeout(() => {
				tapWindowRef.current = null;
			}, DOUBLE_TAP_MS);
			return;
		}

		finish();
	}, [device, finish, setPhase]);

	const toggleLatched = useCallback(() => {
		if (stateRef.current === "denied") {
			retryDenied(() => {
				startedLatchedRef.current = false;
				beginRecording("latched");
			});
			return;
		}
		if (stateRef.current === "transcribing") {
			// The second half of a double tap on Stop must not throw the words away.
			if (Date.now() - transcribingSinceRef.current >= DOUBLE_TAP_MS) discard();
			return;
		}
		if (modeRef.current === "latched" && stateRef.current !== "idle") {
			finish();
			return;
		}
		if (tapWindowRef.current) {
			clearTimeout(tapWindowRef.current);
			tapWindowRef.current = null;
		}
		startedLatchedRef.current = false;
		beginRecording("latched");
	}, [beginRecording, finish, retryDenied, discard]);

	return { state, mode, partial, error, pressIn, pressOut, toggleLatched, subscribeLevel };
}

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { dictationClient } from "../../lib/dictation-client";
import { dictationStreamingEnabled } from "../../lib/dictation-preferences";
import { playDictationSound } from "../../lib/dictation-sound";
import { isDialogOrMenuOpen } from "../../lib/dom-selectors";
import type { DictationEvent } from "../../../shared/dictation";

import type { DictationPhase } from "../../../shared/dictation-controller";

export type { DictationPhase };
export type DictationStage = DictationPhase | "loading";

/** How long a recording that is finishing may hold up the next composer's start. */
const HANDOFF_TIMEOUT_MS = 8000;

type Owner = { end(keep: boolean): void; finish(): Promise<boolean> | null };

/** The composer whose dictation is running. Starting another one finishes it first. */
let owner: Owner | null = null;

type DictationTarget = {
	ownerKey?: string;
	/** Starts the recorder. On-device when unset. */
	start?(): Promise<void>;
	onSubmit?(event: KeyboardEvent): boolean;
	/** Inserts the final transcript or the last available words after an interruption. */
	onText(text: string): void;
	/** Ends the dictated run: kept as typed text, or removed. */
	onEnd(keep: boolean): void;
};

type Handoff = { timer?: number; onBlur?: () => void };

/**
 * Local dictation for one composer. Partial transcripts stream into the
 * composer as they are recognized, replaced by the final wording; microphone
 * levels go straight to the meter (see DictationMeter) so they never re-render
 * the composer. A short click marks dictation opening and closing (see
 * dictation-sound).
 */
export function useDictation(target: DictationTarget) {
	const [phase, setPhase] = useState<DictationPhase>("idle");
	const [engineLoading, setEngineLoading] = useState(false);
	const [error, setError] = useState<string>();
	/** A run belongs to the recorder it started with, so switching recorders ends it. */
	const cloud = Boolean(target.start);
	const targetRef = useRef(target);
	targetRef.current = target;
	const self = useRef<Owner>(null!);
	/** The handoff this composer is waiting on, while it waits for another one's recording to deliver its words. */
	const handoff = useRef<Handoff | null>(null);
	const clearHandoff = useCallback(() => {
		if (!handoff.current) return false;
		window.clearTimeout(handoff.current.timer);
		if (handoff.current.onBlur) window.removeEventListener("blur", handoff.current.onBlur);
		handoff.current = null;
		return true;
	}, []);
	const owns = () => owner === self.current;
	// Listening only while this composer owns a dictation.
	const unsubscribe = useRef<(() => void) | null>(null);
	const waiting = useRef(new Set<(completed: boolean) => void>());
	const stopRequested = useRef(false);
	const offSoundPlayed = useRef(false);
	const playOffSoundOnce = useCallback(() => {
		if (offSoundPlayed.current) return;
		offSoundPlayed.current = true;
		playDictationSound("off");
	}, []);
	const generation = useRef(0);
	const interim = useRef("");
	const awaitingSend = useRef(false);

	const end = useCallback((keep: boolean, completed = false, failure?: string) => {
		generation.current += 1;
		if (owner === self.current) owner = null;
		unsubscribe.current?.();
		unsubscribe.current = null;
		setPhase("idle");
		setEngineLoading(false);
		if (awaitingSend.current && keep && !completed) {
			setError(`${failure ?? "Dictation stopped before it finished."} Your message wasn’t sent. Your draft is still here.`);
		} else if (failure) {
			setError(failure);
		}
		awaitingSend.current = false;
		if (keep && !completed && interim.current) targetRef.current.onText(interim.current);
		interim.current = "";
		targetRef.current.onEnd(keep);
		for (const resolve of waiting.current) resolve(completed);
		waiting.current.clear();
	}, []);
	self.current ??= { end, finish: () => null };

	const onEvent = useCallback(
		(event: DictationEvent) => {
			switch (event.type) {
				case "listening":
					setPhase("listening");
					if (!stopRequested.current) {
						offSoundPlayed.current = false;
						playDictationSound("on");
					}
					break;
				case "engine":
					setEngineLoading(!event.ready);
					break;
				case "finishing":
					stopRequested.current = true;
					setPhase("finishing");
					break;
				case "text":
					interim.current = event.text;
					// The editor replaces the run's letters, so showing every update is safe.
					if (dictationStreamingEnabled()) targetRef.current.onText(event.text);
					break;
				case "end":
					playOffSoundOnce();
					targetRef.current.onText(event.text);
					end(true, true);
					break;
				case "error":
					end(true, false, event.message);
					break;
				case "superseded":
					end(true);
					break;
				case "exit":
					end(true, false, "Dictation stopped unexpectedly.");
					break;
				case "levels":
					break;
			}
		},
		[end, playOffSoundOnce],
	);

	useEffect(() => {
		// A Cloud error stays until the next start: it comes with the choice of On-device.
		if (!error || cloud) return;
		const timer = window.setTimeout(() => setError(undefined), 6000);
		return () => window.clearTimeout(timer);
	}, [error, cloud]);

	/** Cancels a start that is still waiting for another composer's recording to finish. */
	const cancelPendingStart = useCallback(() => {
		if (!clearHandoff()) return false;
		setPhase("idle");
		return true;
	}, [clearHandoff]);

	const halt = useCallback(
		(keep: boolean) => {
			if (cancelPendingStart()) return;
			if (!owns()) return;
			end(keep);
			void dictationClient.cancel();
			playOffSoundOnce();
		},
		[end, cancelPendingStart, playOffSoundOnce],
	);

	useLayoutEffect(() => {
		setPhase("idle");
		setEngineLoading(false);
		setError(undefined);
		const onText = targetRef.current.onText;
		const onEnd = targetRef.current.onEnd;
		return () => {
			clearHandoff();
			if (!owns()) return;
			generation.current += 1;
			for (const resolve of waiting.current) resolve(false);
			waiting.current.clear();
			owner = null;
			unsubscribe.current?.();
			unsubscribe.current = null;
			if (interim.current) onText(interim.current);
			interim.current = "";
			onEnd(true);
			void dictationClient.cancel();
		};
	}, [target.ownerKey, cloud, clearHandoff]);

	const begin = useCallback(() => {
		owner = self.current;
		interim.current = "";
		awaitingSend.current = false;
		stopRequested.current = false;
		offSoundPlayed.current = true;
		const started = ++generation.current;
		unsubscribe.current = dictationClient.onEvent((event) => {
			if (generation.current === started && owns()) onEvent(event);
		});
		setError(undefined);
		setPhase("starting");
		void (targetRef.current.start?.() ?? dictationClient.start()).catch((error: unknown) => {
			if (generation.current !== started) return;
			end(true, false, error instanceof Error ? error.message : "Could not start dictation.");
		});
	}, [onEvent, end]);

	const start = useCallback(() => {
		if (handoff.current) return;
		const previous = owner;
		if (previous && previous !== self.current) {
			// Another composer is still recording or finishing. Let it deliver its words first, so
			// they are not lost, then take over.
			const done = previous.finish();
			if (done) {
				// Each handoff has its own identity, so a callback from one that was cancelled can never act
				// on a newer one.
				const mine: Handoff = {};
				handoff.current = mine;
				setPhase("starting");
				const proceed = () => {
					if (handoff.current !== mine) return;
					clearHandoff();
					if (owner === previous) previous.end(true);
					begin();
				};
				mine.timer = window.setTimeout(proceed, HANDOFF_TIMEOUT_MS);
				if (targetRef.current.start) {
					// Leaving the app withdraws a waiting Cloud start, so it never records in the background.
					mine.onBlur = cancelPendingStart;
					window.addEventListener("blur", mine.onBlur);
				}
				void done.then(proceed);
				return;
			}
			previous.end(true);
		}
		begin();
	}, [begin, clearHandoff, cancelPendingStart]);

	/** Ends the audio and waits for the recognizer's final wording. */
	const stop = useCallback(() => {
		if (!owns() || stopRequested.current) return;
		stopRequested.current = true;
		const stopped = generation.current;
		setPhase("finishing");
		void dictationClient.stop().then(
			() => {
				if (generation.current === stopped) playOffSoundOnce();
			},
			() => {
				if (generation.current !== stopped) return;
				end(true, false, "Could not finish dictation.");
				void dictationClient.cancel();
			},
		);
	}, [end, playOffSoundOnce]);

	const finish = useCallback((purpose?: "send"): Promise<boolean> | null => {
		if (!owns()) return null;
		if (purpose === "send") awaitingSend.current = true;
		const completion = new Promise<boolean>((resolve) => waiting.current.add(resolve));
		stop();
		return completion;
	}, [stop]);

	self.current.finish = finish;

	useEffect(() => {
		if (phase === "idle") return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Enter" && !event.isComposing && targetRef.current.onSubmit?.(event)) {
				event.preventDefault();
				event.stopPropagation();
				return;
			}
			if (event.key !== "Escape") return;
			// A dialog above the composer (a file preview, say) gets the first Escape:
			// dismissing it must not finish the recording underneath.
			if (isDialogOrMenuOpen()) return;
			// Escape belongs to dictation while it runs, not to menus or the page behind.
			event.preventDefault();
			event.stopPropagation();
			halt(false);
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [phase, halt]);

	const toggle = useCallback(() => {
		if (cancelPendingStart()) return;
		if (!owns()) start();
		else if (phase !== "finishing") stop();
	}, [phase, start, stop, cancelPendingStart]);

	return {
		phase,
		stage: phase === "listening" && engineLoading ? ("loading" as const) : phase,
		error,
		toggle,
		finish,
		detach: useCallback(() => halt(true), [halt]),
	};
}

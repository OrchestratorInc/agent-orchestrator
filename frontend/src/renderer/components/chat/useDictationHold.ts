import { useEffect, useRef } from "react";
import type { DictationPhase } from "../../../shared/dictation-controller";
import { dictationMode } from "../../lib/dictation-preferences";

type Toggleable = { phase: DictationPhase; toggle(): void };

/**
 * Hold-to-talk for a dictation hook. A press starts dictation and its release
 * stops it, even when the model was still starting; a keyboard activation
 * takes over from an earlier press so it is never stopped by it.
 */
export function useDictationHold(dictation: Toggleable) {
	const enabled = dictationMode() === "hold";
	const active = dictation.phase !== "idle";
	const pressed = useRef(false);
	const stopWhenStarted = useRef(false);
	const toggle = dictation.toggle;
	useEffect(() => {
		if (!stopWhenStarted.current || !active) return;
		stopWhenStarted.current = false;
		toggle();
	}, [active, toggle]);
	return {
		enabled,
		/** Whether this press starts dictating: hold mode is on and nothing runs yet. */
		press(): boolean {
			if (!enabled || active) return false;
			stopWhenStarted.current = false;
			pressed.current = true;
			return true;
		},
		release() {
			if (!pressed.current) return;
			pressed.current = false;
			if (active) toggle();
			else stopWhenStarted.current = true;
		},
		/** A new activation (a keyboard click) abandons an earlier press. */
		reset() {
			pressed.current = false;
			stopWhenStarted.current = false;
		},
	};
}

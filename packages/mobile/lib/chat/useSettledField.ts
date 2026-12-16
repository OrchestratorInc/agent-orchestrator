import { useCallback, useEffect, useRef, type RefObject } from "react";
import { Platform, type TextInputInstance } from "react-native";

const BLUR_WAIT_MS = 500;

/**
 * iOS reports its grey inline prediction as typed text and takes it back only as the field blurs, so a send waits for the blur.
 * With a `keyboardHolder`, focus passes through that field and back, which keeps the keyboard up.
 */
export function useSettledField(inputRef: RefObject<TextInputInstance | null>, keyboardHolder?: RefObject<TextInputInstance | null>) {
	const waiting = useRef<{ run(): void; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
	const blurred = useCallback(() => {
		const current = waiting.current;
		if (!current) return;
		waiting.current = undefined;
		clearTimeout(current.timer);
		current.run();
		if (keyboardHolder?.current) inputRef.current?.focus();
	}, [inputRef, keyboardHolder]);
	const settle = useCallback((run: () => void) => {
		if (waiting.current) return;
		const field = inputRef.current;
		if (Platform.OS !== "ios" || !field?.isFocused?.()) {
			run();
			return;
		}
		waiting.current = { run, timer: setTimeout(blurred, BLUR_WAIT_MS) };
		if (keyboardHolder?.current) keyboardHolder.current.focus();
		else field.blur();
	}, [inputRef, keyboardHolder, blurred]);
	// A field that goes away before it settles takes its send with it.
	useEffect(() => () => {
		clearTimeout(waiting.current?.timer);
		waiting.current = undefined;
	}, []);
	return { settle, blurred };
}

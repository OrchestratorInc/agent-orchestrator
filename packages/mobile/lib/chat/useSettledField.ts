import { useCallback, useRef, type RefObject } from "react";
import { Platform, type TextInputInstance } from "react-native";

const BLUR_WAIT_MS = 500;

/** iOS reports its grey inline prediction as typed text and takes it back only as the field blurs, so a send waits for the blur. */
export function useSettledField(inputRef: RefObject<TextInputInstance | null>) {
	const waiting = useRef<{ run(): void; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
	const blurred = useCallback(() => {
		const current = waiting.current;
		if (!current) return;
		waiting.current = undefined;
		clearTimeout(current.timer);
		current.run();
	}, []);
	const settle = useCallback((run: () => void) => {
		if (waiting.current) return;
		const field = inputRef.current;
		if (Platform.OS !== "ios" || !field?.isFocused?.()) {
			run();
			return;
		}
		waiting.current = { run, timer: setTimeout(blurred, BLUR_WAIT_MS) };
		field.blur();
	}, [inputRef, blurred]);
	return { settle, blurred };
}

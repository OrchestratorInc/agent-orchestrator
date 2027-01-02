import { KeyboardSensor, PointerSensor, useSensor, useSensors, type KeyboardCoordinateGetter, type KeyboardSensorProps, type PointerSensorProps } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { flushSync } from "react-dom";

// Reorder drags start from the row's primary click surface. The 4px activation
// distance keeps a plain navigation/disclosure click from starting a drag;
// nested action buttons remain outside that activator surface.
const REORDER_ACTIVATION_DISTANCE = 8;

// Module constants: useSensor memoizes on the options object, and new sensors
// change dnd-kit's context, which re-renders every sortable row in the list.
const POINTER_SENSOR_OPTIONS = { activationConstraint: { distance: REORDER_ACTIVATION_DISTANCE } };
// Space-only start so Enter keeps opening the row.
export const KEYBOARD_SENSOR_OPTIONS = {
	coordinateGetter: sortableKeyboardCoordinates as KeyboardCoordinateGetter,
	keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space"] },
};

// dnd-kit also takes focus back after a cancel; RowKeyboardSensor restores it after a drop only.
export const REORDER_ACCESSIBILITY = { restoreFocus: false };

function abortWhenDone<Props extends PointerSensorProps | KeyboardSensorProps>(props: Props, gesture: AbortController): Props {
	return {
		...props,
		onCancel: () => {
			gesture.abort();
			props.onCancel();
		},
		onEnd: () => {
			gesture.abort();
			props.onEnd();
		},
	};
}

// flushSync: dnd-kit skips onDragEnd for a drag that ends before React renders its start.
class RowPointerSensor extends PointerSensor {
	constructor(props: PointerSensorProps) {
		const gesture = new AbortController();
		super(abortWhenDone({ ...props, onStart: (coordinates) => flushSync(() => props.onStart(coordinates)) }, gesture));
		const { signal } = gesture;
		const cancel = () => this["handleCancel"]();
		window.addEventListener("blur", cancel, { signal });
		window.addEventListener("pointermove", (event) => {
			if (event.buttons === 0) cancel();
		}, { capture: true, signal });
	}
}

// dnd-kit ends a keyboard drag only on Space or Escape, not when the person clicks or types elsewhere.
class RowKeyboardSensor extends KeyboardSensor {
	constructor(props: KeyboardSensorProps) {
		const gesture = new AbortController();
		super(abortWhenDone({
			...props,
			onEnd: () => {
				props.onEnd();
				requestAnimationFrame(() => {
					const row = props.context.current.draggableNodes.get(props.active);
					(row?.activatorNode.current ?? row?.node.current)?.focus();
				});
			},
		}, gesture));
		const { signal } = gesture;
		const cancel = () => this["handleCancel"](new Event("cancel"));
		window.addEventListener("blur", cancel, { signal });
		window.addEventListener("pointerdown", cancel, { capture: true, signal });
		window.addEventListener("focusout", cancel, { capture: true, signal });
	}
}

export function useReorderSensors(keyboardOptions = KEYBOARD_SENSOR_OPTIONS) {
	return useSensors(
		useSensor(RowPointerSensor, POINTER_SENSOR_OPTIONS),
		useSensor(RowKeyboardSensor, keyboardOptions),
	);
}

// Browsers dispatch a click after pointerup even when dnd-kit has just completed
// a drag. Suppress only that same-turn synthetic click; if no click follows,
// clear the guard before the next user interaction.
export function usePostDragClickGuard() {
	const guardedIdRef = useRef<string | null>(null);
	const clearTimerRef = useRef<number | null>(null);

	const markDragEnded = useCallback((id: string) => {
		guardedIdRef.current = id;
		if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
		clearTimerRef.current = window.setTimeout(() => {
			guardedIdRef.current = null;
			clearTimerRef.current = null;
		}, 0);
	}, []);

	const consumeClick = useCallback((id: string) => {
		if (guardedIdRef.current !== id) return false;
		guardedIdRef.current = null;
		if (clearTimerRef.current !== null) {
			window.clearTimeout(clearTimerRef.current);
			clearTimerRef.current = null;
		}
		return true;
	}, []);

	useEffect(() => () => {
		if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
	}, []);

	return useMemo(() => ({ consumeClick, markDragEnded }), [consumeClick, markDragEnded]);
}

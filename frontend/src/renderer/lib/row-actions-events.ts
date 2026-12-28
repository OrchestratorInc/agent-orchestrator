import type { PointerEvent } from "react";

/**
 * Keeps a press on a row's own action buttons from reaching the row (its
 * press, drag and selection). Only presses on the container's own DOM count:
 * a dialog the actions open (the archive confirm) is portalled out of the row
 * but stays its React child, so its backdrop's pointerdown bubbles through
 * here too. Stopping that one also stops the native event before `document`,
 * where Radix listens for presses outside the dialog, so the backdrop could
 * not close it.
 */
export function stopOwnPointerDown(event: PointerEvent<HTMLElement>) {
	if (event.target instanceof Node && event.currentTarget.contains(event.target)) event.stopPropagation();
}

import { useSyncExternalStore } from "react";
import { useUiStore } from "../stores/ui-store";
import { modularSidebarEnabled } from "./modular-sidebar";

/**
 * Which tab strip the tab shortcuts (previous/next tab, close tab, reopen
 * closed tab) act on: the right sidebar's, while the person last clicked or
 * focused something inside it, else the centre pane's. Tracked from pointer
 * and focus events, so clicking a sidebar tab, or text in a sidebar panel that
 * takes no focus, both count. Only the Modular sidebar's tabs take them, and
 * only while the sidebar is open.
 */

const INSPECTOR_SELECTOR = '[data-testid="panel-inspector"]';
const OPEN_INSPECTOR_SELECTOR = '[data-testid="panel-inspector"]:not([data-state="collapsed"])';

let inInspector = false;
let tracking = false;
const listeners = new Set<() => void>();

function set(next: boolean): void {
	if (next === inInspector) return;
	inInspector = next;
	for (const listener of listeners) listener();
}

/** A menu draws outside the strip it opened from, so a click in one changes nothing. */
const MENU_SELECTOR = '[role="menu"], [data-radix-popper-content-wrapper]';

function note(event: Event): void {
	const target = event.target;
	if (target instanceof Element && target.closest(MENU_SELECTOR) !== null) return;
	set(target instanceof Element && target.closest(INSPECTOR_SELECTOR) !== null);
}

function track(): void {
	if (tracking || typeof document === "undefined") return;
	tracking = true;
	document.addEventListener("pointerdown", note, true);
	document.addEventListener("focusin", note, true);
}

/** Whether the tab shortcuts should act on the right sidebar's tabs now. */
export function tabShortcutsTargetInspector(): boolean {
	track();
	return inInspector && modularSidebarEnabled(useUiStore.getState()) && document.querySelector(OPEN_INSPECTOR_SELECTOR) !== null;
}

function subscribe(listener: () => void): () => void {
	track();
	listeners.add(listener);
	// Modular sidebar switching on or off changes the answer too.
	const unsubscribeStore = useUiStore.subscribe(listener);
	return () => {
		listeners.delete(listener);
		unsubscribeStore();
	};
}

/** `tabShortcutsTargetInspector`, re-rendering when it changes. */
export function useTabShortcutsTargetInspector(): boolean {
	return useSyncExternalStore(subscribe, tabShortcutsTargetInspector, () => false);
}

/** Hands the tab shortcuts back to the centre pane, as when the sidebar closes. */
export function leaveInspectorShortcutScope(): void {
	set(false);
}

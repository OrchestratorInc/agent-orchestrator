import type { KeyboardEvent } from "react";

export function answerQuestionByNumber(event: KeyboardEvent, docked: HTMLElement | null): boolean {
	if (!/^[0-9]$/.test(event.key) || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing || event.keyCode === 229) return false;
	const form = [...(docked?.querySelectorAll("[data-testid=elicitation-dock] form") ?? [])].at(-1);
	if (!form || form.dispatchEvent(new window.KeyboardEvent("keydown", { key: event.key, repeat: event.repeat, bubbles: true, cancelable: true }))) return false;
	event.preventDefault();
	return true;
}

let compositionEndedAt = 0;
window.addEventListener("compositionend", (event) => (compositionEndedAt = event.timeStamp), true);

// Some input methods (IBus Hangul) deliver a composing Escape after compositionend, stamped with its earlier press time.
export function isImeEscape(event: KeyboardEvent): boolean {
	return event.key === "Escape" && event.timeStamp < compositionEndedAt;
}

let compositionEndedAt = 0;
window.addEventListener("compositionend", (event) => (compositionEndedAt = event.timeStamp), true);

// Some input methods (IBus Hangul) deliver a composing Escape after compositionend, stamped with its earlier press time.
export function isStrayEscape(event: KeyboardEvent): boolean {
	return event.key === "Escape" && (event.repeat || event.timeStamp < compositionEndedAt);
}

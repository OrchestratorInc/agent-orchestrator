const focusedFold = new WeakMap<HTMLElement, string>();

const foldOf = (button: HTMLElement) => button.closest<HTMLElement>("[data-separator]")?.dataset.expandIndex ?? "";

/**
 * Pierre draws the buttons that show folded lines without a name or a tab stop,
 * and redraws them on every render. Run after each: a focused one hands its focus
 * to the redrawn button, else to the next fold, else to the file's header.
 */
export function prepareFoldedLineButtons(host: HTMLElement, label: string): void {
	const root = host.shadowRoot;
	if (!root) return;
	const buttons = [...root.querySelectorAll<HTMLElement>("[data-expand-button]")];
	for (const button of buttons) {
		if (!button.hasAttribute("data-expand-all-button")) button.setAttribute("aria-label", label);
		if (button.tabIndex === 0) continue;
		button.tabIndex = 0;
		button.addEventListener("focus", () => focusedFold.set(host, foldOf(button)));
		// A redraw can blur the button too, but only as it leaves the page.
		button.addEventListener("blur", () => queueMicrotask(() => { if (button.isConnected) focusedFold.delete(host); }));
		button.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			button.click();
		});
	}
	const fold = focusedFold.get(host);
	if (fold === undefined || root.activeElement) return;
	focusedFold.delete(host);
	if (document.activeElement !== document.body) return;
	const visible = buttons.filter((button) => button.getClientRects().length > 0);
	const next = visible.find((button) => foldOf(button) === fold) ?? visible.find((button) => Number(foldOf(button)) > Number(fold));
	(next ?? host.querySelector<HTMLElement>("[data-review-item-id] button"))?.focus({ preventScroll: true });
}

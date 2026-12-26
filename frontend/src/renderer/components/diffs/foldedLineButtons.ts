const focused = new WeakMap<HTMLElement, { button: HTMLElement; fold: string; kind?: string }>();
const FILE_ROW = "[data-review-item-id] button";

const foldOf = (button: HTMLElement) => button.closest<HTMLElement>("[data-separator]")?.dataset.expandIndex ?? "";
const kindOf = (button: HTMLElement) => ["up", "down", "both", "all-button"].find((kind) => button.hasAttribute(`data-expand-${kind}`));

/**
 * Pierre draws the buttons that show folded lines without a name or a tab stop,
 * and redraws them on every render. Run after each: a focused one hands its focus
 * to the redrawn button, else to the nearest fold, else to the file's header or the diff itself.
 */
export function prepareFoldedLineButtons(host: HTMLElement, label: string): void {
	const root = host.shadowRoot;
	if (!root) return;
	const buttons = [...root.querySelectorAll<HTMLElement>("[data-expand-button]")];
	for (const button of buttons) {
		if (!button.hasAttribute("data-expand-all-button")) button.setAttribute("aria-label", label);
		if (button.tabIndex === 0) continue;
		button.tabIndex = 0;
		button.addEventListener("focus", () => focused.set(host, { button, fold: foldOf(button), kind: kindOf(button) }));
		// A redraw can blur the button too, but only as it leaves the page.
		button.addEventListener("blur", () => queueMicrotask(() => { if (button.isConnected && focused.get(host)?.button === button) focused.delete(host); }));
		button.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			button.click();
		});
	}
	const last = focused.get(host);
	if (!last || root.activeElement) return;
	focused.delete(host);
	if (document.activeElement !== document.body) return;
	const visible = buttons.filter((button) => button.getClientRects().length > 0);
	const sameFold = visible.filter((button) => foldOf(button) === last.fold);
	const next = sameFold.find((button) => kindOf(button) === last.kind) ?? sameFold[0] ?? visible.find((button) => Number(foldOf(button)) > Number(last.fold));
	const row = host.querySelector<HTMLElement>(FILE_ROW) ?? host.closest("section")?.querySelector<HTMLElement>(FILE_ROW);
	const target = next ?? row ?? visible.at(-1) ?? host;
	if (target === host) {
		host.tabIndex = -1;
		host.addEventListener("blur", () => host.removeAttribute("tabindex"), { once: true });
	}
	target.focus({ preventScroll: true });
}

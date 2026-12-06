import { useEffect, useId, useRef } from "react";

const FALLBACK_ATTR = "data-tab-stop-fallback";

/**
 * Keeps the selected tab visible: when selection moves (⌃Tab, arrows, a
 * shortcut) in a strip that scrolls horizontally, scroll it into view.
 *
 * Roving-tabindex fallback: when no tab in the list is active (so none has
 * tabindex 0), make the first tab tabbable. The fallback is stripped and
 * recomputed on every render so it never leaves a second tab stop behind.
 */
export function useTabListTabStop<T extends HTMLElement>() {
	const ref = useRef<T | null>(null);
	const tabIdPrefix = useId();
	const nextTabId = useRef(0);
	const lastSelected = useRef<Element | null>(null);
	const scrollFrame = useRef<number | null>(null);
	useEffect(() => () => {
		if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
	}, []);
	// A separate semantic owner lets visually adjacent menu/close controls stay
	// outside the tablist. The observer follows child updates too (for example
	// inline rename), so it is created once per list and owner, not per render.
	const ownership = useRef<{ list: Element; owner: Element; observer: MutationObserver; sync: () => void } | null>(null);
	useEffect(() => () => {
		ownership.current?.observer.disconnect();
		ownership.current = null;
	}, []);
	useEffect(() => {
		const list = ref.current;
		const owner = list?.querySelector<HTMLElement>("[data-tablist-owner]") ?? null;
		// A render that changed the tabs is reflected at once; the observer covers
		// changes made outside React between renders.
		if (ownership.current?.list === list && ownership.current?.owner === owner) {
			ownership.current.sync();
			return;
		}
		ownership.current?.observer.disconnect();
		ownership.current = null;
		if (!list || !owner) return;
		const syncOwnership = () => {
			const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'));
			tabs.forEach((tab) => { if (!tab.id) tab.id = `${tabIdPrefix}-tab-${nextTabId.current++}`; });
			const owns = tabs.map((tab) => tab.id).join(" ");
			if (owner.getAttribute("aria-owns") !== owns) owner.setAttribute("aria-owns", owns);
		};
		syncOwnership();
		const observer = new MutationObserver(syncOwnership);
		observer.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ["role", "id"] });
		ownership.current = { list, owner, observer, sync: syncOwnership };
	});
	useEffect(() => {
		const list = ref.current;
		if (!list) return;
		const selected = list.querySelector('[role="tab"][aria-selected="true"]');
		if (selected && selected !== lastSelected.current) {
			// scrollIntoView forces a layout. Run synchronously, it laid out the whole
			// page mid-commit on every new tab; in the next frame it shares the
			// layout the browser does anyway, and a burst of tabs scrolls once.
			if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
			scrollFrame.current = requestAnimationFrame(() => {
				scrollFrame.current = null;
				const current = list.querySelector('[role="tab"][aria-selected="true"]');
				(current as HTMLElement | null)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
			});
		}
		lastSelected.current = selected;
		list.querySelectorAll<HTMLElement>(`[${FALLBACK_ATTR}]`).forEach((el) => {
			el.removeAttribute(FALLBACK_ATTR);
			el.tabIndex = -1;
		});
		const tabs = list.querySelectorAll<HTMLElement>('[role="tab"]');
		if (tabs.length === 0) return;
		if (Array.from(tabs).some((tab) => tab.tabIndex === 0)) return;
		tabs[0].setAttribute(FALLBACK_ATTR, "");
		tabs[0].tabIndex = 0;
	});
	return ref;
}

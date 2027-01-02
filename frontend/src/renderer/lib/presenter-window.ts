import { PRESENTER_WINDOW_NAME } from "../../shared/presenter-window";

/** An empty window in the app's look, for the app to draw in, or null when it was refused. */
export function openPresenterWindow(title: string): Window | null {
	const opened = window.open("about:blank", PRESENTER_WINDOW_NAME, "popup,width=1120,height=720");
	if (!opened) return null;
	const page = opened.document;
	page.head.replaceChildren();
	page.body.replaceChildren();
	for (const { name, value } of document.documentElement.attributes) page.documentElement.setAttribute(name, value);
	// Only the app's own window has the desktop behind it to show through.
	page.documentElement.removeAttribute("data-window-translucent");
	for (const sheet of document.querySelectorAll<HTMLElement>('style, link[rel="stylesheet"]')) {
		const copy = page.importNode(sheet, true);
		if (sheet instanceof HTMLLinkElement) copy.setAttribute("href", sheet.href);
		page.head.append(copy);
	}
	page.title = title;
	return opened;
}

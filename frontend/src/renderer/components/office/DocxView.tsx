import { useEffect, useRef, useState } from "react";
import { isSystemBrowserLink, openLinkInSystemBrowser } from "../../lib/external-link-policy";
import { normalizeBulletGlyphs } from "../../lib/docx-bullets";
import { sharePictures } from "../../lib/docx-pictures";
import { loadChunk } from "../../lib/office-chunk";

/**
 * The document's own frame. It runs no scripts (sandbox) and loads nothing
 * from anywhere (its policy), and the document's styles stay inside it. The
 * app can still reach in to draw the pages and handle links.
 */
const FRAME = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'"></head><body style="margin:0;overflow:hidden"><div></div></body></html>`;

/** After the library's own styles: pages sit on the pane's backdrop, as a PDF's do. */
const PAGE_STYLE = ".docx-wrapper{background:transparent!important;padding:12px!important}";
const PAGE_GAP = 24;

let library: Promise<typeof import("docx-preview")> | null = null;

/** Loads the renderer on first use; a load that failed is tried again. */
function loadLibrary(): Promise<typeof import("docx-preview")> {
	library ??= loadChunk(() => import("docx-preview")).catch((error: unknown) => {
		library = null;
		throw error;
	});
	return library;
}

/** A Word document's pages, shrunk to the pane's width when they are wider. */
export function DocxView({ bytes, onError, onShown, path }: {
	bytes: Uint8Array;
	onError: (error: unknown) => void;
	onShown: () => void;
	path: string;
}) {
	const frameRef = useRef<HTMLIFrameElement>(null);
	// Counted, not flagged: a frame moved in the page loads its empty document again.
	const [loads, setLoads] = useState(0);
	const callbacks = useRef({ onError, onShown });
	callbacks.current = { onError, onShown };

	useEffect(() => {
		const frame = frameRef.current;
		// Until it loads, the frame's document may have no body.
		const frameDocument = loads > 0 ? frame?.contentDocument : null;
		const root = frameDocument?.body?.firstElementChild as HTMLElement | null | undefined;
		if (!frame || !frameDocument || !root) return;
		let cancelled = false;
		const fit = () => {
			root.style.zoom = "1";
			const width = Math.max(0, ...Array.from(root.querySelectorAll("section"), (page) => page.offsetWidth));
			const room = frame.clientWidth - PAGE_GAP;
			root.style.zoom = width > room && room > 0 ? String(room / width) : "1";
			frame.style.height = `${Math.ceil(frameDocument.body.getBoundingClientRect().height)}px`;
		};
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
		// Links leave for the system browser; one inside the document scrolls to its place.
		const onClick = (event: MouseEvent) => {
			const link = (event.target as Element | null)?.closest?.("a[href]");
			if (!link) return;
			event.preventDefault();
			const href = link.getAttribute("href") ?? "";
			if (href.startsWith("#")) frameDocument.getElementById(href.slice(1))?.scrollIntoView({ block: "start" });
			else if (event.button === 0 && isSystemBrowserLink(href)) void openLinkInSystemBrowser(href);
		};
		// Shortcuts pressed while the frame has focus are the viewer's.
		const onKeyDown = (event: KeyboardEvent) => {
			const { altKey, code, ctrlKey, key, metaKey, shiftKey } = event;
			const forwarded = new KeyboardEvent("keydown", { altKey, bubbles: true, cancelable: true, code, ctrlKey, key, metaKey, shiftKey });
			if (!frame.dispatchEvent(forwarded)) event.preventDefault();
		};
		frameDocument.addEventListener("click", onClick);
		frameDocument.addEventListener("auxclick", onClick);
		frameDocument.addEventListener("keydown", onKeyDown);
		void (async () => {
			const { parseAsync, renderDocument } = await loadLibrary();
			if (cancelled) return;
			// Drawn aside first, so a document superseded while drawing never shows.
			const drawn = frameDocument.createElement("div");
			// Embedded HTML (altChunks) is left out; fonts and images come as data:, which the frame allows.
			const options = { renderAltChunks: false, useBase64URL: true };
			const parsed = await parseAsync(bytes, options);
			sharePictures(parsed);
			normalizeBulletGlyphs(parsed);
			drawn.append(...await renderDocument(parsed, options));
			if (cancelled) return;
			const style = frameDocument.createElement("style");
			style.textContent = PAGE_STYLE;
			root.replaceChildren(drawn, style);
			fit();
			observer?.observe(frame.parentElement ?? frame);
			observer?.observe(root);
			callbacks.current.onShown();
		})().catch((error: unknown) => {
			if (!cancelled) callbacks.current.onError(error);
		});
		return () => {
			cancelled = true;
			observer?.disconnect();
			frameDocument.removeEventListener("click", onClick);
			frameDocument.removeEventListener("auxclick", onClick);
			frameDocument.removeEventListener("keydown", onKeyDown);
		};
	}, [bytes, loads]);

	return (
		<iframe
			className="block w-full border-0 [color-scheme:light]"
			onLoad={() => setLoads((count) => count + 1)}
			ref={frameRef}
			sandbox="allow-same-origin"
			srcDoc={FRAME}
			title={path}
		/>
	);
}

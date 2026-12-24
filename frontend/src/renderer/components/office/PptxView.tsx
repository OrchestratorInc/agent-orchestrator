import { useEffect, useRef, type RefObject } from "react";
import type { PptxViewer } from "@aiden0z/pptx-renderer";
import { isSystemBrowserLink, openLinkInSystemBrowser } from "../../lib/external-link-policy";
import { loadChunk } from "../../lib/office-chunk";
import { escapeChartTooltipText } from "../../lib/pptx-chart-text";
import { withoutExternalTargets } from "../../lib/pptx-external-targets";
import { checkSlides, withChartsCapped } from "../../lib/pptx-limits";
import { OFFICE_ZIP_LIMITS, OfficeTooLargeError } from "../../lib/office-zip";

/** The renderer's own archive limits, set to what checkOfficeZip allows. */
const RENDERER_ZIP_LIMITS = {
	maxEntries: OFFICE_ZIP_LIMITS.pptx.entries,
	maxEntryUncompressedBytes: OFFICE_ZIP_LIMITS.pptx.total,
	maxTotalUncompressedBytes: OFFICE_ZIP_LIMITS.pptx.total,
	maxMediaBytes: OFFICE_ZIP_LIMITS.pptx.total,
	maxConcurrency: 8,
};
// Slides are drawn in the app's own page: a chart's tooltip shows the file's text as text, never as markup.
escapeChartTooltipText();

const PANE_PADDING = 24;
const MIN_SLIDE_WIDTH = 480;

/** Resolves once the window is visible: slides draw far slower in a hidden one. */
function windowVisible(signal: AbortSignal): Promise<void> {
	if (document.visibilityState === "visible") return Promise.resolve();
	return new Promise((resolve) => {
		document.addEventListener("visibilitychange", () => {
			if (document.visibilityState === "visible") resolve();
		}, { signal });
	});
}

/** A presentation's slides in a column, fit to the pane's width; slides draw as they near the viewport. */
export function PptxView({ bytes, onError, onShown, path, scrollRef }: {
	bytes: Uint8Array;
	onError: (error: unknown) => void;
	onShown: () => void;
	path: string;
	scrollRef: RefObject<HTMLElement | null>;
}) {
	const hostRef = useRef<HTMLDivElement>(null);
	const callbacks = useRef({ onError, onShown });
	callbacks.current = { onError, onShown };

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const abort = new AbortController();
		let viewer: PptxViewer | undefined;
		const onClick = (event: MouseEvent) => {
			const link = (event.target as Element).closest("a[href]");
			const href = link?.getAttribute("href") ?? "";
			if (!link || href.startsWith("#")) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.button === 0 && isSystemBrowserLink(href)) void openLinkInSystemBrowser(href);
		};
		host.addEventListener("click", onClick, { capture: true, signal: abort.signal });
		host.addEventListener("auxclick", onClick, { capture: true, signal: abort.signal });
		void (async () => {
			const { buildPresentation, parseZipLazyMedia, PptxViewer: Viewer } = await loadChunk(() => import("@aiden0z/pptx-renderer"));
			await windowVisible(abort.signal);
			if (abort.signal.aborted) return;
			// The archive has passed checkOfficeZip, so the renderer's own, tighter
			// limits (4,000 parts, 32 MiB a part) would only refuse decks this allows.
			const files = await parseZipLazyMedia(bytes.slice().buffer, RENDERER_ZIP_LIMITS).catch((error: unknown) => {
				throw error instanceof Error && error.message.startsWith("PPTX zip limit exceeded") ? new OfficeTooLargeError() : error;
			});
			if (abort.signal.aborted) return;
			checkSlides(files);
			const presentation = buildPresentation(withChartsCapped(withoutExternalTargets(files)), { lazySlides: true });
			// A whole slide fits the pane: in a wide pane its height is the limit.
			const pane = scrollRef.current;
			const ratio = presentation.height > 0 ? presentation.width / presentation.height : 0;
			const fit = () => { host.style.maxWidth = pane && ratio > 0 && pane.clientHeight > PANE_PADDING ? `${Math.max(MIN_SLIDE_WIDTH, Math.round((pane.clientHeight - PANE_PADDING) * ratio))}px` : ""; };
			fit();
			if (pane && typeof ResizeObserver !== "undefined") {
				const observer = new ResizeObserver(fit);
				observer.observe(pane);
				abort.signal.addEventListener("abort", () => observer.disconnect());
			}
			viewer = new Viewer(host, { externalMedia: "block", fitMode: "contain", pdfjs: false, scrollContainer: scrollRef.current ?? undefined });
			viewer.load(presentation);
			await viewer.renderList({ batchSize: 4, initialSlides: 4, windowed: true });
			if (!abort.signal.aborted) callbacks.current.onShown();
		})().catch((error: unknown) => {
			if (!abort.signal.aborted) callbacks.current.onError(error);
		});
		return () => {
			abort.abort();
			viewer?.destroy();
			host.replaceChildren();
		};
	}, [bytes, scrollRef]);

	return <div aria-label={path} className="mx-auto select-text" ref={hostRef} role="document" />;
}

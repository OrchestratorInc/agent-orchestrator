import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask, TextLayer } from "pdfjs-dist";
import { useArtifactZoomTarget } from "../lib/artifact-zoom";
import { aoBridge } from "../lib/bridge";
import { isWebLink, openLinkInSystemBrowser } from "../lib/external-link-policy";
import { registerPdfDocumentText } from "../lib/pdf-document-text";
import { formatBytes } from "./ReadOnlyFileView";
import { PanelMessage } from "./WorkspaceDiffView";
import { Pressable } from "./ui/pressable";
import { usePdfArtifactFind } from "../hooks/usePdfArtifactFind";

type Pdfjs = typeof import("pdfjs-dist");
type PageSize = { width: number; height: number };

const PAGE_GAP = 12;
/** pdf.js's viewer cap: past it a page draws at lower resolution and CSS stretches it. */
const MAX_CANVAS_PIXELS = 2 ** 25;
/** Chromium refuses a canvas side longer than this. */
const MAX_CANVAS_SIDE = 16_384;

/**
 * The bitmap scale for a page of this CSS size: the display's pixel ratio,
 * lowered so the canvas stays within MAX_CANVAS_PIXELS and MAX_CANVAS_SIDE.
 */
export function pdfOutputScale(width: number, height: number, pixelRatio: number): number {
	if (width <= 0 || height <= 0) return pixelRatio;
	return Math.min(pixelRatio, Math.sqrt(MAX_CANVAS_PIXELS / (width * height)), MAX_CANVAS_SIDE / width, MAX_CANVAS_SIDE / height);
}
const PADDING = 12;
const MAX_SCALE = 2;
/** How long a zoom settles before pages redraw at the new scale; until then the last drawing stretches. */
const REDRAW_DELAY_MS = 150;
/** The largest PDF read into memory for preview. */
const MAX_PDF_BYTES = 100 * 1024 * 1024;

class PdfTooLargeError extends Error {
	readonly code: string = "PDF_TOO_LARGE_ERROR";
	constructor(readonly size: number) {
		super("PDF too large to preview");
	}
}

/**
 * The scroll offset that keeps a point of the page stack under the anchor as
 * the pages resize from before to after. Pages scale but the gaps between
 * them do not, so the point keeps its page and its relative place within it.
 */
export function anchoredPdfScrollTop(scrollTop: number, anchorY: number, before: readonly number[], after: readonly number[], gap = PAGE_GAP, padding = PADDING): number {
	const y = scrollTop + anchorY - padding;
	let top = 0;
	let nextTop = 0;
	let page = 0;
	while (page < before.length - 1 && y >= top + before[page] + gap) {
		top += before[page] + gap;
		nextTop += after[page] + gap;
		page += 1;
	}
	const height = before[page] ?? 0;
	// Within the page it scales with the page; in the gap below it, it does not.
	const within = Math.min(y - top, height);
	const scaled = height > 0 ? within * (after[page] ?? 0) / height : within;
	return nextTop + scaled + (y - top - within) + padding - anchorY;
}

let pdfjsModule: Promise<Pdfjs> | null = null;

/** Loads pdf.js and its worker on first use. */
function loadPdfjs(): Promise<Pdfjs> {
	pdfjsModule ??= Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]).then(([pdfjs, worker]) => {
		pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
		return pdfjs;
	});
	return pdfjsModule;
}

/**
 * A PDF's pages, fit to the pane width, with a text layer over each page so
 * its text can be selected. In the artifact viewer the zoom multiplies that
 * fit, anchored at the pinch point. Pages draw as they near the viewport and release
 * their drawing once they are far from it. A file over MAX_PDF_BYTES is not read.
 * A cloud file is cross-origin to the renderer, so its bytes are read through
 * the main process.
 */
export function PdfPreview({ cloud = false, cover = false, firstPageOnly = false, load, onError, path, src }: {
	cloud?: boolean;
	/** A tiny tile: the first page fills the box edge to edge and is cropped, with no padding, backdrop or loading text. */
	cover?: boolean;
	firstPageOnly?: boolean;
	/** Reads the document's bytes itself (a cloud attachment); src then only keys it. */
	load?: () => Promise<Uint8Array>;
	onError: () => void;
	path: string;
	src: string;
}) {
	const { t } = useTranslation();
	const [loaded, setLoaded] = useState<{ pdf: PDFDocumentProxy; pdfjs: Pdfjs; sizes: PageSize[] } | null>(null);
	const [width, setWidth] = useState(0);
	const [height, setHeight] = useState(0);
	const [tooLarge, setTooLarge] = useState<number | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const onErrorRef = useRef(onError);
	onErrorRef.current = onError;
	const loadRef = useRef(load);
	loadRef.current = load;
	const { controller: zoomController, zoom } = useArtifactZoomTarget(!firstPageOnly);
	const zoomRef = useRef(zoom);
	usePdfArtifactFind(loaded?.pdf, scrollRef, !cover && !firstPageOnly && !cloud);

	// Keeps the point under the pinch (or the pane's center) in place as the pages resize.
	useLayoutEffect(() => {
		const previous = zoomRef.current;
		zoomRef.current = zoom;
		const element = scrollRef.current;
		const anchor = zoomController?.takeAnchor();
		if (!element || previous === zoom) return;
		const rect = element.getBoundingClientRect();
		const ax = anchor ? anchor.clientX - rect.left : element.clientWidth / 2;
		const ay = anchor ? anchor.clientY - rect.top : element.clientHeight / 2;
		const ratio = zoom / previous;
		element.scrollLeft = (element.scrollLeft + ax - PADDING) * ratio + PADDING - ax;
		// Matches the page heights PdfPage lays out, at the old and new zoom.
		const heights = (level: number) => loaded && width > 0 ? loaded.sizes.map((size) => Math.floor(size.height * (Math.min(width / size.width, MAX_SCALE) * level))) : [];
		const before = heights(previous);
		element.scrollTop = before.length > 0
			? anchoredPdfScrollTop(element.scrollTop, ay, before, heights(zoom))
			: (element.scrollTop + ay - PADDING) * ratio + PADDING - ay;
	}, [loaded, width, zoom, zoomController]);

	useEffect(() => {
		let cancelled = false;
		let loadingTask: PDFDocumentLoadingTask | null = null;
		setLoaded(null);
		setTooLarge(null);
		void (async () => {
			const pdfjs = await loadPdfjs();
			const data = loadRef.current ? await loadRef.current() : cloud ? await aoBridge.cloudArtifact.fetch(src) : await readPdf(src);
			if (data.byteLength > MAX_PDF_BYTES) throw new PdfTooLargeError(data.byteLength);
			if (cancelled) return;
			loadingTask = pdfjs.getDocument({ data });
			const pdf = await loadingTask.promise;
			const sizes = await Promise.all(Array.from({ length: firstPageOnly || cover ? Math.min(pdf.numPages, 1) : pdf.numPages }, async (_, index) => {
				const { width, height } = (await pdf.getPage(index + 1)).getViewport({ scale: 1 });
				return { width, height };
			}));
			if (!cancelled) setLoaded({ pdf, pdfjs, sizes });
		})().catch((error: unknown) => {
			if (cancelled) return;
			if (error instanceof PdfTooLargeError) setTooLarge(error.size);
			else onErrorRef.current();
		});
		return () => {
			cancelled = true;
			void loadingTask?.destroy();
		};
	}, [cloud, cover, firstPageOnly, src]);

	useEffect(() => {
		const element = scrollRef.current;
		if (!loaded || !element || cover || firstPageOnly) return;
		return registerPdfDocumentText(element, () => readPdfText(loaded.pdf));
	}, [cover, firstPageOnly, loaded]);

	useEffect(() => {
		const element = scrollRef.current;
		if (!element || typeof ResizeObserver === "undefined") return;
		let timer: number | null = null;
		let measured = false;
		const observer = new ResizeObserver(([entry]) => {
			if (timer !== null) window.clearTimeout(timer);
			// A drag-resize settles before the pages redraw at the new width.
			timer = window.setTimeout(() => {
				setWidth(Math.floor(entry.contentRect.width));
				setHeight(Math.floor(entry.contentRect.height));
			}, measured ? 120 : 0);
			measured = true;
		});
		observer.observe(element);
		return () => {
			if (timer !== null) window.clearTimeout(timer);
			observer.disconnect();
		};
	}, []);

	const navigateToPage = useCallback((pageNumber: number) => {
		const container = scrollRef.current;
		const target = container?.querySelector<HTMLElement>(`[data-page-number="${pageNumber}"]`);
		if (!container || !target) return;
		const containerRect = container.getBoundingClientRect();
		const targetRect = target.getBoundingClientRect();
		container.scrollTop += targetRect.top - containerRect.top;
		target.focus({ preventScroll: true });
		target.dispatchEvent(new Event("artifact-find-reveal"));
	}, []);

	if (cover) {
		if (tooLarge !== null) return null;
		const page = loaded?.sizes[0];
		return (
			// Centered both ways, so a page wider or taller than the box crops evenly; a portrait page shows its top.
			<div aria-label={path} className="flex min-h-0 min-w-0 flex-1 items-start justify-center overflow-hidden" ref={scrollRef} role="document">
				{loaded && page && width > 0 && height > 0 ? (
					<PdfPage pageNumber={1} pdf={loaded.pdf} pdfjs={loaded.pdfjs} root={scrollRef} scale={Math.max(width / page.width, height / page.height)} size={page} />
				) : null}
			</div>
		);
	}
	if (tooLarge !== null) return <PanelMessage>{t("files.explorer.tooLarge", { size: formatBytes(tooLarge) })}</PanelMessage>;
	return (
		<div aria-label={path} className="board-scrollbar min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain bg-surface p-3" data-artifact-scroll="" data-pdf-document="" ref={scrollRef} role="document">
			{!loaded ? (
				<PanelMessage>{t("files.loading")}</PanelMessage>
			) : width > 0 ? (
				// w-max keeps pages wider than the pane scrollable from their left edge.
				<div className="mx-auto flex w-max min-w-full flex-col items-center" data-selection-feedback="" style={{ gap: PAGE_GAP }}>
					{loaded.sizes.map((size, index) => (
						<PdfPage key={index} onNavigateToPage={navigateToPage} pageNumber={index + 1} pdf={loaded.pdf} pdfjs={loaded.pdfjs} root={scrollRef} scale={Math.min(width / size.width, MAX_SCALE) * zoom} size={size} />
					))}
				</div>
			) : null}
		</div>
	);
}

async function readPdfText(pdf: PDFDocumentProxy): Promise<string> {
	const pages: string[] = [];
	for (let page = 1; page <= pdf.numPages; page++) {
		const content = await (await pdf.getPage(page)).getTextContent();
		pages.push(content.items.map((item) => ("str" in item ? item.str : "")).join(""));
	}
	return pages.join("\n");
}

async function readPdf(src: string): Promise<Uint8Array> {
	const response = await fetch(src);
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const declaredSize = Number(response.headers.get("content-length")) || 0;
	if (declaredSize > MAX_PDF_BYTES) {
		void response.body?.cancel();
		throw new PdfTooLargeError(declaredSize);
	}
	return new Uint8Array(await response.arrayBuffer());
}

type PdfLinkRect = { left: number; top: number; width: number; height: number };
type PdfLinkTarget =
	| { id: string; kind: "web"; rect: PdfLinkRect; url: string }
	| { id: string; kind: "page"; rect: PdfLinkRect; pageNumber: number };
type PdfLinkAnnotation = {
	id?: unknown;
	subtype?: unknown;
	rect?: unknown;
	url?: unknown;
	dest?: unknown;
};

async function readPdfPageLinks(pdf: PDFDocumentProxy, pageNumber: number): Promise<PdfLinkTarget[]> {
	const page = await pdf.getPage(pageNumber);
	const annotations = (await page.getAnnotations({ intent: "display" })) as PdfLinkAnnotation[];
	if (!annotations.length) return [];
	const viewport = page.getViewport({ scale: 1 });
	const links: PdfLinkTarget[] = [];
	for (let index = 0; index < annotations.length; index++) {
		const annotation = annotations[index];
		if (annotation.subtype !== "Link" || !Array.isArray(annotation.rect) || annotation.rect.length < 4) continue;
		const rectCoords = annotation.rect.slice(0, 4);
		if (!rectCoords.every((value): value is number => typeof value === "number" && Number.isFinite(value))) continue;
		const [x1, y1] = viewport.convertToViewportPoint(rectCoords[0], rectCoords[1]) as [number, number];
		const [x2, y2] = viewport.convertToViewportPoint(rectCoords[2], rectCoords[3]) as [number, number];
		const rect: PdfLinkRect = {
			left: Math.min(x1, x2),
			top: Math.min(y1, y2),
			width: Math.max(0, Math.abs(x2 - x1)),
			height: Math.max(0, Math.abs(y2 - y1)),
		};
		if (rect.width <= 0 || rect.height <= 0) continue;
		const id = typeof annotation.id === "string" && annotation.id ? annotation.id : `${pageNumber}-${index}`;
		if (typeof annotation.url === "string" && isWebLink(annotation.url)) {
			links.push({ id, kind: "web", rect, url: annotation.url });
			continue;
		}
		if (annotation.dest == null) continue;
		try {
			const resolved = typeof annotation.dest === "string"
				? await pdf.getDestination(annotation.dest)
				: annotation.dest;
			if (!Array.isArray(resolved) || resolved.length === 0 || resolved[0] == null) continue;
			const targetIndex = typeof resolved[0] === "number" && Number.isInteger(resolved[0])
				? resolved[0]
				: typeof resolved[0] === "object"
					? await pdf.getPageIndex(resolved[0] as Parameters<PDFDocumentProxy["getPageIndex"]>[0])
					: -1;
			const targetPage = targetIndex + 1;
			if (targetPage >= 1 && targetPage <= pdf.numPages) {
				links.push({ id, kind: "page", rect, pageNumber: targetPage });
			}
		} catch {
			// Skip unresolved internal destinations.
		}
	}
	return links;
}

function PdfPage({ onNavigateToPage, pageNumber, pdf, pdfjs, root, scale, size }: {
	onNavigateToPage?: (pageNumber: number) => void;
	pageNumber: number;
	pdf: PDFDocumentProxy;
	pdfjs: Pdfjs;
	root: React.RefObject<HTMLDivElement | null>;
	scale: number;
	size: PageSize;
}) {
	const { t } = useTranslation();
	const pageRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const textRef = useRef<HTMLDivElement>(null);
	const [near, setNear] = useState(false);
	const [links, setLinks] = useState<PdfLinkTarget[]>([]);
	const drawnRef = useRef(false);
	useEffect(() => {
		const page = pageRef.current;
		const reveal = () => setNear(true);
		page?.addEventListener("artifact-find-reveal", reveal);
		return () => page?.removeEventListener("artifact-find-reveal", reveal);
	}, []);
	// The page resizes with every zoom step; it redraws once the zoom settles.
	const [drawScale, setDrawScale] = useState(scale);
	useEffect(() => {
		if (scale === drawScale) return;
		const timer = window.setTimeout(() => setDrawScale(scale), drawnRef.current ? REDRAW_DELAY_MS : 0);
		return () => window.clearTimeout(timer);
	}, [drawScale, scale]);

	useEffect(() => {
		const page = pageRef.current;
		if (!page) return;
		if (typeof IntersectionObserver === "undefined") {
			setNear(true);
			return;
		}
		const observer = new IntersectionObserver((entries) => {
			setNear(entries[entries.length - 1].isIntersecting);
		}, { root: root.current, rootMargin: "100% 0px" });
		observer.observe(page);
		return () => observer.disconnect();
	}, [root]);

	// A page far from the viewport drops its bitmap, text layer and parsed page data.
	useEffect(() => {
		const canvas = canvasRef.current;
		const text = textRef.current;
		if (near || !drawnRef.current || !canvas || !text) return;
		drawnRef.current = false;
		canvas.width = 0;
		canvas.height = 0;
		text.replaceChildren();
		void pdf.getPage(pageNumber).then((page) => page.cleanup()).catch(() => {});
	}, [near, pageNumber, pdf]);

	// pdf.js's end-of-content marker: while a drag selection is in progress it
	// covers the page so the selection doesn't jump to the end of the text.
	useEffect(() => {
		const text = textRef.current;
		if (!text) return;
		const start = () => text.classList.add("selecting");
		const end = () => text.classList.remove("selecting");
		text.addEventListener("pointerdown", start);
		document.addEventListener("pointerup", end);
		return () => {
			text.removeEventListener("pointerdown", start);
			document.removeEventListener("pointerup", end);
		};
	}, []);

	useEffect(() => {
		const canvas = canvasRef.current;
		const text = textRef.current;
		if (!near || !canvas || !text) return;
		let cancelled = false;
		let renderTask: RenderTask | null = null;
		let textLayer: TextLayer | null = null;
		void (async () => {
			const page = await pdf.getPage(pageNumber);
			if (cancelled) return;
			const viewport = page.getViewport({ scale: drawScale });
			// A deep zoom draws at a capped resolution; the canvas's CSS size stretches it to the page.
			const ratio = pdfOutputScale(viewport.width, viewport.height, window.devicePixelRatio || 1);
			// A redraw paints offscreen and swaps in one step, so a zoomed page never blanks.
			const target = drawnRef.current ? document.createElement("canvas") : canvas;
			target.width = Math.floor(viewport.width * ratio);
			target.height = Math.floor(viewport.height * ratio);
			drawnRef.current = true;
			renderTask = page.render({ canvas: target, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] });
			await renderTask.promise;
			if (cancelled) return;
			if (target !== canvas) {
				canvas.width = target.width;
				canvas.height = target.height;
				canvas.getContext("2d")?.drawImage(target, 0, 0);
			}
			text.replaceChildren();
			textLayer = new pdfjs.TextLayer({ container: text, textContentSource: page.streamTextContent(), viewport });
			await textLayer.render();
			const endOfContent = document.createElement("div");
			endOfContent.className = "endOfContent";
			text.append(endOfContent);
		})().catch(() => {
			// A cancelled or failed page keeps its blank sheet; the others still draw.
		});
		return () => {
			cancelled = true;
			renderTask?.cancel();
			textLayer?.cancel();
		};
	}, [drawScale, near, pageNumber, pdf, pdfjs]);

	useEffect(() => {
		if (!near || !onNavigateToPage) {
			setLinks([]);
			return;
		}
		let cancelled = false;
		void readPdfPageLinks(pdf, pageNumber)
			.then((next) => {
				if (!cancelled) setLinks(next);
			})
			.catch(() => {
				if (!cancelled) setLinks([]);
			});
		return () => {
			cancelled = true;
		};
	}, [near, onNavigateToPage, pageNumber, pdf]);

	const width = Math.floor(size.width * scale);
	const height = Math.floor(size.height * scale);
	return (
		<div
			className="relative shrink-0 overflow-hidden rounded-xs bg-white"
			data-page-number={pageNumber}
			ref={pageRef}
			style={{ height, width, "--total-scale-factor": scale, "--scale-round-x": "1px", "--scale-round-y": "1px" } as CSSProperties}
			tabIndex={-1}
		>
			<canvas aria-hidden="true" className="absolute inset-0 size-full" ref={canvasRef} />
			<div className="pdf-text-layer textLayer" ref={textRef} />
			{links.length > 0 && onNavigateToPage ? (
				<div className="pointer-events-none absolute inset-0" data-pdf-link-layer="">
					{links.map((link) => {
						const style: CSSProperties = {
							left: link.rect.left * scale,
							top: link.rect.top * scale,
							width: link.rect.width * scale,
							height: link.rect.height * scale,
						};
						return link.kind === "web" ? (
							<a
								aria-label={link.url}
								className="pointer-events-auto absolute block rounded-xs focus-visible:outline-2 focus-visible:outline-ring"
								href={link.url}
								key={link.id}
								onClick={(event) => {
									event.preventDefault();
									void openLinkInSystemBrowser(link.url);
								}}
								rel="noopener noreferrer"
								style={style}
								target="_blank"
							/>
						) : (
							<Pressable
								aria-label={t("files.pdf.page", { page: link.pageNumber })}
								className="pointer-events-auto absolute block rounded-xs focus-visible:outline-2 focus-visible:outline-ring"
								key={link.id}
								onClick={() => onNavigateToPage(link.pageNumber)}
								style={style}
							/>
						);
					})}
				</div>
			) : null}
		</div>
	);
}

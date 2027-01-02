import { useEffect, useMemo, type RefObject } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useArtifactFindRegistration } from "../components/ArtifactFindScope";
import { createArtifactFindEngine, type ArtifactFindAdapter } from "../lib/artifact-find";
import type { ArtifactSearchPreparedText } from "../../../../backend/internal/renderpage/artifact_find";

export const PDF_PREPARED_TEXT_CACHE_BUDGET_BYTES = 16 * 1024 * 1024;

function preparedTextBytes(prepared: ArtifactSearchPreparedText): number {
	return prepared.text.length * 2 + (prepared.starts.length + prepared.ends.length) * 8;
}

/** Search every page's text without eagerly painting its canvas or text layer. */
export function usePdfArtifactFind(pdf: PDFDocumentProxy | undefined, root: RefObject<HTMLDivElement | null>, enabled: boolean): void {
	const register = useArtifactFindRegistration();
	const engine = useMemo(createArtifactFindEngine, []);
	useEffect(() => {
		const element = root.current;
		if (!register || !pdf || !element || !enabled) return;
		const textCache = new Map<number, Promise<string>>();
		const preparedCache = new Map<number, ArtifactSearchPreparedText>();
		let preparedBytes = 0;
		let preparedCacheFull = false;
		let pendingReveal: number | undefined;
		const adapter: ArtifactFindAdapter = {
			async search(query, signal) {
				const hits: Array<{ page: number; occurrence: number }> = [];
				let hasText = false, incomplete = false;
				for (let page = 1; page <= pdf.numPages; page++) {
					if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
					let text = textCache.get(page);
					if (!text) {
						text = pdf.getPage(page).then((page) => page.getTextContent()).then((content) => content.items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join(""));
						textCache.set(page, text);
					}
					try {
						const content = await text;
						hasText ||= Boolean(content.trim());
						const prepared = preparedCache.get(page);
						if (prepared) {
							(await engine.occurrencesPreparedAsync(prepared, query, signal)).forEach((_, occurrence) => hits.push({ page, occurrence }));
						} else if (preparedCacheFull) {
							(await engine.occurrencesAsync(content, query, signal)).forEach((_, occurrence) => hits.push({ page, occurrence }));
						} else {
							const next = await engine.prepareText(content, signal);
							const size = preparedTextBytes(next);
							if (preparedBytes + size <= PDF_PREPARED_TEXT_CACHE_BUDGET_BYTES) {
								preparedCache.set(page, next);
								preparedBytes += size;
							} else {
								preparedCacheFull = true;
							}
							(await engine.occurrencesPreparedAsync(next, query, signal)).forEach((_, occurrence) => hits.push({ page, occurrence }));
						}
					} catch (err) {
						if (signal.aborted) throw err;
						incomplete = true;
					}
				}
				if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
				const layers = new Map<HTMLElement, Awaited<ReturnType<typeof engine.search>>>();
				for (const page of element.querySelectorAll<HTMLElement>("[data-page-number]")) {
					const layer = page.querySelector<HTMLElement>(".pdf-text-layer");
					if (layer) layers.set(page, await engine.search(layer, query, signal));
				}
				return {
					total: hits.length,
					warning: incomplete ? "partial" : hasText ? undefined : "noText",
					clear: engine.clear,
					paint(active, reveal) {
						if (signal.aborted) return;
						const selected = hits[active];
						if (reveal && selected) pendingReveal = active;
						const ranges: Awaited<ReturnType<typeof engine.search>> = [];
						let activeRange: (typeof ranges)[number] | undefined;
						for (const page of element.querySelectorAll<HTMLElement>("[data-page-number]")) {
							const matches = layers.get(page) ?? [];
							if (Number(page.dataset.pageNumber) === selected?.page) {
								activeRange = matches[selected.occurrence];
								if (pendingReveal === active && !activeRange) {
									page.scrollIntoView({ block: "center" });
									page.dispatchEvent(new Event("artifact-find-reveal"));
								}
							}
							for (const match of matches) ranges.push(match);
						}
						engine.paint(ranges, activeRange ? ranges.indexOf(activeRange) : -1, document);
						if (activeRange && pendingReveal === active) { engine.reveal(activeRange); pendingReveal = undefined; }
					},
				};
			},
		};
		const unregister = register(element, adapter);
		return () => { unregister(); engine.clear(); };
	}, [pdf, root, register, enabled, engine]);
}

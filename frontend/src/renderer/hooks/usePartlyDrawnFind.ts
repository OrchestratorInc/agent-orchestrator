import { useEffect, useMemo, type RefObject } from "react";
import { useArtifactFindRegistration } from "../components/ArtifactFindScope";
import { createArtifactFindEngine } from "../lib/artifact-find";

const SLICE_MS = 8;
/** A part's place is an estimate until it is drawn, so reaching it can take more than one step. */
const MAX_REVEAL_STEPS = 5;

/** A text in parts, such as lines or table rows, only some of which are in the page. */
export type PartlyDrawnText = {
	count: number;
	/** The texts of one part a match lies within. */
	texts: (part: number) => readonly string[];
	drawn: () => Iterable<readonly [part: number, element: HTMLElement]>;
	show: (part: number) => void;
};

/** Searches a whole text of which only the parts near the screen are drawn. */
export function usePartlyDrawnFind(root: RefObject<HTMLElement | null>, text: PartlyDrawnText | null, cut: boolean): void {
	const register = useArtifactFindRegistration();
	const engine = useMemo(createArtifactFindEngine, []);
	useEffect(() => {
		const element = root.current;
		if (!register || !element || !text) return;
		let known: { query: string; hits: number[]; first: Map<number, number> } | undefined;
		let reveal: { hit: number; steps: number } | undefined;
		const findAll = async (query: string, signal: AbortSignal) => {
			if (known?.query === query) return known;
			const hits: number[] = [];
			const first = new Map<number, number>();
			let deadline = performance.now() + SLICE_MS;
			for (let part = 0; part < text.count; part += 1) {
				for (const value of text.texts(part)) {
					for (const _match of await engine.occurrencesAsync(value, query, signal)) {
						if (!first.has(part)) first.set(part, hits.length);
						hits.push(part);
					}
				}
				if (performance.now() < deadline) continue;
				await new Promise((resolve) => setTimeout(resolve, 0));
				if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
				deadline = performance.now() + SLICE_MS;
			}
			return known = { query, hits, first };
		};
		const unregister = register(element, {
			async search(query, signal) {
				const { hits, first } = await findAll(query, signal);
				const drawn = new Map<number, Awaited<ReturnType<typeof engine.search>>>();
				for (const [part, node] of text.drawn()) if (first.has(part)) drawn.set(part, await engine.search(node, query, signal));
				return {
					total: hits.length,
					warning: cut ? "partial" : undefined,
					clear: engine.clear,
					paint(active, scroll) {
						if (signal.aborted) return;
						const part = hits[active];
						const match = part === undefined ? undefined : drawn.get(part)?.[active - first.get(part)!];
						const matches = [...drawn.values()].flat();
						engine.paint(matches, match ? matches.indexOf(match) : -1, document);
						if (scroll) reveal = { hit: active, steps: 0 };
						if (part === undefined || reveal?.hit !== active) return;
						if (match?.[0]?.startContainer.isConnected) {
							engine.reveal(match);
							reveal = undefined;
							return;
						}
						reveal.steps += 1;
						text.show(part);
						if (reveal.steps === MAX_REVEAL_STEPS || (drawn.has(part) && !match)) reveal = undefined;
					},
				};
			},
		});
		return () => { unregister(); engine.clear(); };
	}, [cut, engine, register, root, text]);
}

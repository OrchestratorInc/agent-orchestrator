import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchArtifactSource } from "../hooks/useSessionWorkspaceFiles";
import { useArtifactName } from "../hooks/useMoreArtifacts";
import type { ArtifactRow } from "../lib/artifacts";
import { deckPage, readSlideDeck } from "../lib/slide-deck";

const SLIDE_WIDTH = 1000;
const SLIDE_HEIGHT = SLIDE_WIDTH * 9 / 16;
/** The viewer's space around a slide, as a part of the card's width. */
const MARGIN = 0.016;

/** A deck's card: its first slide, whole, drawn as the viewer's rail draws it. A file whose slides cannot be told apart is a "page", as it opens. */
export function SlideDeckThumbnail({ row, onState }: { row: ArtifactRow; onState: (state: "ready" | "page" | "failed") => void }) {
	const { t } = useTranslation();
	const nameOf = useArtifactName();
	const container = useRef<HTMLSpanElement>(null);
	const frame = useRef<HTMLIFrameElement>(null);
	const [drawn, setDrawn] = useState<string>();
	const [size, setSize] = useState({ width: 0, height: 0 });
	const deck = useQuery({
		queryKey: ["artifact-slides", row.rawUrl ?? "", row.sessionId, row.path, row.updatedAt],
		queryFn: async () => readSlideDeck((await fetchArtifactSource(row.sessionId, row.path, row.rawUrl, t("files.error.loadArtifact"))).content) !== null,
		staleTime: Infinity,
		gcTime: 10 * 60_000,
		retry: false,
	});
	useLayoutEffect(() => {
		const element = container.current;
		if (!element) return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry && entry.contentRect.width > 0) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			if (!frame.current || event.source !== frame.current.contentWindow || event.data?.jsonrpc !== "2.0" || event.data.method !== "ao/deckDrawn") return;
			setDrawn(String(event.data.params?.search ?? ""));
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, []);
	const space = 2 * MARGIN * size.width;
	const scale = Math.min((size.width - space) / SLIDE_WIDTH, (size.height - space) / SLIDE_HEIGHT);
	const shown = deck.data === true && scale > 0;
	const state = deck.isError ? "failed" : deck.data === false ? "page" : shown && drawn !== undefined ? "ready" : undefined;
	useEffect(() => {
		if (state) onState(state);
	}, [onState, state]);
	return (
		<span ref={container} className="absolute inset-0 block bg-background">
			{shown ? (
				<iframe
					ref={frame}
					data-drawn={drawn ?? "no"}
					className="absolute left-1/2 top-1/2 border-0"
					loading="eager"
					sandbox="allow-scripts allow-same-origin"
					src={deckPage(row.inlineUrl!, { mode: "rail", width: SLIDE_WIDTH })}
					// oxlint-disable-next-line shadcn/no-inline-styles -- the slide drawn at its own size and scaled to the card, which is measured
					style={{ width: SLIDE_WIDTH, height: SLIDE_HEIGHT, transform: `translate(-50%, -50%) scale(${scale})` }}
					tabIndex={-1}
					title={nameOf(row.name)}
				/>
			) : null}
		</span>
	);
}

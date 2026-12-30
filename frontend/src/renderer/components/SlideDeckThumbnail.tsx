import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { fetchArtifactSource } from "../hooks/useSessionWorkspaceFiles";
import { artifactTitle, type ArtifactRow } from "../lib/artifacts";
import { deckPage, readSlideDeck } from "../lib/slide-deck";

const SLIDE_WIDTH = 1000;
const SLIDE_HEIGHT = SLIDE_WIDTH * 9 / 16;
/** The viewer's space around a slide, as a part of the card's width. */
const MARGIN = 0.016;

/** A deck's card: its first slide, whole, drawn as the viewer's rail draws it. A file whose slides cannot be told apart shows `fallback`, as it opens. */
export function SlideDeckThumbnail({ row, fallback }: { row: ArtifactRow; fallback: ReactNode }) {
	const { t } = useTranslation();
	const container = useRef<HTMLSpanElement>(null);
	const [near, setNear] = useState(false);
	const [size, setSize] = useState({ width: 0, height: 0 });
	const deck = useQuery({
		queryKey: ["artifact-slides", row.rawUrl ?? "", row.sessionId, row.path, row.updatedAt],
		queryFn: async () => readSlideDeck((await fetchArtifactSource(row.sessionId, row.path, row.rawUrl, t("files.error.loadArtifact"))).content) !== null,
		enabled: near,
		staleTime: Infinity,
		gcTime: 10 * 60_000,
		retry: false,
	});
	const plain = deck.isError || deck.data === false;
	useLayoutEffect(() => {
		const element = container.current;
		if (!element) return;
		const seen = new IntersectionObserver(([entry]) => {
			if (!entry?.isIntersecting) return;
			setNear(true);
			seen.disconnect();
		}, { rootMargin: "200px" });
		const resized = new ResizeObserver(([entry]) => {
			if (entry && entry.contentRect.width > 0) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
		});
		seen.observe(element);
		resized.observe(element);
		return () => {
			seen.disconnect();
			resized.disconnect();
		};
	}, [plain]);
	if (plain) return fallback;
	const space = 2 * MARGIN * size.width;
	const scale = Math.min((size.width - space) / SLIDE_WIDTH, (size.height - space) / SLIDE_HEIGHT);
	const drawn = deck.data === true && scale > 0;
	return (
		<span inert ref={container} aria-hidden="true" className="pointer-events-none absolute inset-0 block overflow-hidden bg-background" data-preview-state={drawn ? "content" : "loading"}>
			{drawn ? (
				<iframe
					className="absolute left-1/2 top-1/2 border-0"
					loading="eager"
					sandbox="allow-scripts allow-same-origin"
					src={deckPage(row.inlineUrl!, { mode: "rail", width: SLIDE_WIDTH })}
					style={{ width: SLIDE_WIDTH, height: SLIDE_HEIGHT, transform: `translate(-50%, -50%) scale(${scale})` }}
					tabIndex={-1}
					title={artifactTitle(row.name)}
				/>
			) : null}
		</span>
	);
}

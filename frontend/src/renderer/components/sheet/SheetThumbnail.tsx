import { useEffect, useRef } from "react";
import { fetchArtifactSource } from "../../hooks/useSessionWorkspaceFiles";
import { subscribeToSnapshotTheme } from "../../lib/artifact-preview";
import type { ArtifactRow } from "../../lib/artifacts";
import { loadSheetLibrary, openBook, type Book } from "../../lib/sheet-engine";
import { drawSheet } from "./sheet-drawing";

/** How wide a part of the sheet a card shows, in the sheet's own pixels. */
const SHOWN_WIDTH = 400;

/** The top left of a spreadsheet's first worksheet, drawn once as its viewer draws it. */
export function SheetThumbnail({ onState, row: { path, rawUrl, sessionId } }: {
	/** "page" when the file is not a plain spreadsheet, which its viewer shows as a page too. */
	onState: (state: "ready" | "page" | "failed") => void;
	row: ArtifactRow;
}) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	useEffect(() => {
		const canvas = canvasRef.current;
		const context = canvas?.getContext("2d");
		if (!canvas || !context) return onState("failed");
		let current = true;
		let book: Book | null = null;
		let observer: ResizeObserver | undefined;
		let unsubscribe: (() => void) | undefined;
		const draw = () => {
			const tab = book?.tabs[0];
			if (!book || !tab || canvas.clientWidth === 0) return;
			const scale = canvas.clientWidth / SHOWN_WIDTH;
			const pixels = window.devicePixelRatio || 1;
			canvas.width = Math.round(canvas.clientWidth * pixels);
			canvas.height = Math.round(canvas.clientHeight * pixels);
			context.setTransform(scale * pixels, 0, 0, scale * pixels, 0, 0);
			drawSheet(canvas, context, { engine: book.engine, height: canvas.clientHeight / scale, tab, width: SHOWN_WIDTH });
		};
		Promise.all([loadSheetLibrary(), fetchArtifactSource(sessionId, path, rawUrl, "The spreadsheet could not be read"), document.fonts?.ready]).then(([library, { content }]) => {
			if (!current) return;
			book = openBook(library, content);
			if (!book) return onState("page");
			draw();
			observer = new ResizeObserver(draw);
			observer.observe(canvas);
			unsubscribe = subscribeToSnapshotTheme(draw);
			onState("ready");
		}).catch(() => { if (current) onState("failed"); });
		return () => {
			current = false;
			observer?.disconnect();
			unsubscribe?.();
			book?.engine.free();
		};
	}, [onState, path, rawUrl, sessionId]);
	return <canvas className="block size-full" ref={canvasRef} />;
}

import { lazy, Suspense, useEffect, useLayoutEffect } from "react";
import { useArtifactPageEdits } from "../hooks/useArtifactPageEdits";
import { useSheetEditor } from "../hooks/useSheetEditor";
import type { ArtifactFrameOwner } from "../lib/artifact-frame-cache";
import { ArtifactPageFrame } from "./ArtifactPageFrame";
import { ArtifactPageTextEditing } from "./ArtifactPageTextEditor";

const loadWorkbook = () => import("./sheet/SheetWorkbook");
// Rendered once the formula engine is there, which the grid's own start waits for too.
const SheetWorkbook = lazy(async () => {
	const { init, SheetWorkbook } = await loadWorkbook();
	await init();
	return { default: SheetWorkbook };
});

/** A local spreadsheet file. One whose tables are not plain grids shows as the page it is. */
export function SheetFileView({ name, onPage, owner, page, path, rawUrl, readOnly, revision, sessionId, toolbarHost }: {
	name: string;
	/** Told while the file shows as a page. Pass a stable function. */
	onPage?: (shown: boolean) => void;
	owner: ArtifactFrameOwner;
	page: string;
	path: string;
	rawUrl?: string;
	readOnly: boolean;
	revision: string;
	sessionId: string;
	toolbarHost: HTMLElement | null;
}) {
	const edits = useArtifactPageEdits({ path, rawUrl, revision, sessionId });
	const { content, hold, unreadable } = edits;
	useEffect(() => hold(), [hold]);
	useEffect(() => { loadWorkbook().catch(() => undefined); }, []);
	const editor = useSheetEditor(edits);
	const asPage = unreadable || editor.failed;
	useLayoutEffect(() => {
		if (!asPage || !onPage) return;
		onPage(true);
		return () => onPage(false);
	}, [asPage, onPage]);
	if (asPage) {
		return (
			<ArtifactPageTextEditing edits={edits} enabled={!readOnly} toolbarHost={toolbarHost}>
				<ArtifactPageFrame owner={owner} revision={edits.shown} src={page} title={name} />
			</ArtifactPageTextEditing>
		);
	}
	if (!editor.view) return null;
	return (
		<Suspense fallback={null}>
			<SheetWorkbook content={content} edits={edits} editor={editor} onHistory={editor.history} readOnly={readOnly} view={editor.view} />
		</Suspense>
	);
}

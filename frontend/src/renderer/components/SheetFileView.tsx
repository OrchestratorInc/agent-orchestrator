import { lazy, Suspense, useEffect } from "react";
import { useArtifactPageEdits } from "../hooks/useArtifactPageEdits";
import { useSheetEditor } from "../hooks/useSheetEditor";
import type { ArtifactFrameOwner } from "../lib/artifact-frame-cache";
import { ArtifactPageFrame } from "./ArtifactPageFrame";
import { ArtifactPageTextEditing } from "./ArtifactPageTextEditor";

const SheetWorkbook = lazy(() => import("./sheet/SheetWorkbook").then((module) => ({ default: module.SheetWorkbook })));

/** A local spreadsheet file. One whose tables are not plain grids shows as the page it is. */
export function SheetFileView({ name, owner, page, path, rawUrl, readOnly, revision, sessionId, toolbarHost }: {
	name: string;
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
	const { content, hold, stepHistory, unreadable } = edits;
	useEffect(() => hold(), [hold]);
	const editor = useSheetEditor(edits);
	if (unreadable || editor.failed) {
		return (
			<ArtifactPageTextEditing edits={edits} enabled={!readOnly} toolbarHost={toolbarHost}>
				<ArtifactPageFrame owner={owner} revision={edits.shown} src={page} title={name} />
			</ArtifactPageTextEditing>
		);
	}
	if (!editor.view) return null;
	return (
		<Suspense fallback={null}>
			<SheetWorkbook content={content} editor={editor} onHistory={stepHistory} readOnly={readOnly} view={editor.view} />
		</Suspense>
	);
}

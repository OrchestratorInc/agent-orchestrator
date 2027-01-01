import { useCallback, useEffect, useLayoutEffect } from "react";
import { useArtifactPageEdits } from "../hooks/useArtifactPageEdits";
import { useBoardEditor } from "../hooks/useBoardEditor";
import type { ArtifactFrameOwner } from "../lib/artifact-frame-cache";
import { pictureUrl } from "../lib/board-picture";
import { ArtifactPageFrame } from "./ArtifactPageFrame";
import { ArtifactPageTextEditing } from "./ArtifactPageTextEditor";
import { BoardCanvas } from "./board/BoardCanvas";
import type { ToolsPlace } from "./board/BoardTools";

// Step 1 only: the placements to choose from, for the pictures. The choice replaces it.
const toolsPlace = () => (window.localStorage.getItem("ao-board-tools") ?? "bottom") as ToolsPlace;

/** A local whiteboard file. One that holds no board, or an item left open, shows as the page it is. */
export function BoardFileView({ name, onPage, owner, page, path, rawUrl, readOnly, revision, sessionId, toolbarHost }: {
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
	const { hold, registerHandover, unreadable } = edits;
	useEffect(() => hold(), [hold]);
	const { board, commit, failed, history } = useBoardEditor(edits);
	const sourceOf = useCallback((src: string) => pictureUrl(src, { sessionId, path, rawUrl }), [path, rawUrl, sessionId]);
	const asPage = unreadable || failed;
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
	if (!board) return null;
	return <BoardCanvas board={board} cameraKey={`${sessionId}\n${path}`} commit={commit} label={name} onHandover={registerHandover} onHistory={history} readOnly={readOnly} sourceOf={sourceOf} toolsPlace={toolsPlace()} />;
}

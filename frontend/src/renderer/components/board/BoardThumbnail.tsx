import { useCallback, useEffect, useState } from "react";
import { fetchArtifactSource } from "../../hooks/useSessionWorkspaceFiles";
import type { ArtifactRow } from "../../lib/artifacts";
import { readBoard, type Board } from "../../lib/board-file";
import { pictureUrl } from "../../lib/board-picture";
import { BoardCanvas } from "./BoardCanvas";

const nothing = () => undefined;
const noHandover = () => nothing;

/** The whole board, drawn once as its viewer draws it. */
export function BoardThumbnail({ onState, row: { path, rawUrl, sessionId } }: {
	/** "page" when the file holds no board, which its viewer shows as a page too. */
	onState: (state: "ready" | "page" | "failed") => void;
	row: ArtifactRow;
}) {
	const [board, setBoard] = useState<Board | null>(null);
	useEffect(() => {
		let current = true;
		Promise.all([fetchArtifactSource(sessionId, path, rawUrl, "The board could not be read"), document.fonts?.ready]).then(([{ content }]) => {
			if (!current) return;
			const read = readBoard(content);
			setBoard(read);
			onState(read ? "ready" : "page");
		}).catch(() => { if (current) onState("failed"); });
		return () => { current = false; };
	}, [onState, path, rawUrl, sessionId]);
	const sourceOf = useCallback((src: string) => pictureUrl(src, { sessionId, path, rawUrl }), [path, rawUrl, sessionId]);
	return board ? <BoardCanvas board={board} cameraKey={`card\n${sessionId}\n${path}`} commit={nothing} label="" onHandover={noHandover} onHistory={nothing} picture readOnly sourceOf={sourceOf} /> : null;
}

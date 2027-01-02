import { useCallback, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { fetchArtifactSource } from "../../hooks/useSessionWorkspaceFiles";
import { artifactTitle } from "../../lib/artifacts";
import { readBoard } from "../../lib/board-file";
import { pictureUrl } from "../../lib/board-picture";
import { BoardCanvas } from "./BoardCanvas";

const nothing = () => undefined;
const noHandover = () => nothing;

/** A saved version of a board, to look at. One that holds no board, or could not be read, shows as the page it was. */
export function BoardVersion({ page, path, rawUrl, sessionId, version }: { page: ReactNode; path: string; rawUrl?: string; sessionId: string; version: number }) {
	const { t } = useTranslation();
	const { data: board, isPending } = useQuery({
		queryKey: ["board-version", sessionId, path, version],
		queryFn: async () => readBoard((await fetchArtifactSource(sessionId, path, rawUrl, t("files.error.loadArtifact"), version)).content),
		retry: 1,
		staleTime: Number.POSITIVE_INFINITY,
	});
	const sourceOf = useCallback((src: string) => pictureUrl(src, { sessionId, path, rawUrl }), [path, rawUrl, sessionId]);
	if (isPending) return null;
	if (!board) return page;
	return <BoardCanvas board={board} cameraKey={`version\n${sessionId}\n${path}\n${version}`} commit={nothing} label={artifactTitle(path.slice(path.lastIndexOf("/") + 1))} onHandover={noHandover} onHistory={nothing} readOnly sourceOf={sourceOf} />;
}

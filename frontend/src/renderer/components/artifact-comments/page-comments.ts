import { createContext, useContext } from "react";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import type { FileAnnotationModel } from "../WorkspaceDiffView";

/** A page's comments, for a view the app draws itself, which then picks and pins them in place of the page. */
export type PageComments = {
	annotation: FileAnnotationModel;
	path: string;
	queue: ArtifactCommentQueue;
	/** The threads the view shows beside their place. */
	setPlaced: (ids: ReadonlySet<string>) => void;
};

export const PageCommentsContext = createContext<PageComments | null>(null);

export const usePageComments = () => useContext(PageCommentsContext);

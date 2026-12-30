import { useContext, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { IMAGE_CHECKERBOARD, svgDataUrl } from "../lib/image-files";
import { PanelMessage } from "./WorkspaceDiffView";
import { LocalArtifactMediaComments, LocalMediaBoxLayerContext, LocalMediaCommentsContext } from "./artifact-comments/LocalArtifactMediaComments";

/** An unpublished SVG takes notes as an image does: a point or a box. */
export function SvgFileView({ content, notes = false, path }: { content: string; notes?: boolean; path: string }) {
	const { t } = useTranslation();
	const src = useMemo(() => svgDataUrl(content), [content]);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const queue = useContext(LocalMediaCommentsContext);
	const boxLayer = useContext(LocalMediaBoxLayerContext);
	if (failedSrc === src) return <PanelMessage>{t("files.imagePreviewFailed")}</PanelMessage>;
	if (notes && queue) {
		return (
			// Its picture fills the box absolutely, so the box needs the plain view's 70vh, and its checkerboard.
			// oxlint-disable-next-line shadcn/no-arbitrary-values, shadcn/no-inline-styles -- the plain view's own 70vh and checkerboard, below
			<div className="grid h-[70vh] min-h-48 min-w-0 grid-rows-1 overflow-hidden p-3" data-testid="svg-note-view" style={{ background: IMAGE_CHECKERBOARD }}>
				{/* Remade for another file, not when the agent rewrites this one: a note being written keeps its place and text. */}
				<LocalArtifactMediaComments boxLayer={boxLayer} key={queue.key} kind="image" onError={() => setFailedSrc(src)} queue={queue} src={src} title={path} />
			</div>
		);
	}
	return (
		<div className="grid place-items-center p-3 text-passive">
			<img
				alt={path}
				className="max-h-[70vh] max-w-full object-contain"
				onError={() => setFailedSrc(src)}
				src={src}
				style={{ background: IMAGE_CHECKERBOARD }}
			/>
		</div>
	);
}

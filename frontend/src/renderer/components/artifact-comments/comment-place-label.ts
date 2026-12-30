import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import { formatArtifactCommentTime, PICKED_ELEMENT_PREFIX } from "../../../shared/artifact-comments";

/** An image's place shows on the image, so it has no label; the agent still gets every place in full. */
export function useCommentPlaceLabel() {
	const { t } = useTranslation();
	return useCallback((place: ArtifactCommentPlace): string | null => {
		switch (place.kind) {
			case "selection":
				return `“${place.quote.length > 60 ? `${place.quote.slice(0, 60).trimEnd()}…` : place.quote}”`;
			case "line":
				return place.endLine !== undefined && place.endLine > place.line
					? t("artifactComments.anchorLines", { start: place.line, end: place.endLine })
					: t("artifactComments.local.line", { line: place.line });
			case "media":
				return place.anchor.kind === "video" ? formatArtifactCommentTime(place.anchor.time ?? 0) : null;
			case "described":
				// A picked element with no text, by what it is: `image "Revenue chart"`.
				if (place.where.startsWith(PICKED_ELEMENT_PREFIX)) return place.where.slice(PICKED_ELEMENT_PREFIX.length);
				// As the agent got it: "at 01:23 in the video, a region near …" keeps only its moment.
				return /^at (\d+:\d{2}(?::\d{2})?) in the video/.exec(place.where)?.[1] ?? null;
			case "file":
				return t("artifactComments.local.wholeFile");
		}
	}, [t]);
}

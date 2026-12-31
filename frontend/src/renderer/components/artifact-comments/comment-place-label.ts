import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import { formatArtifactCommentTime, PICKED_ELEMENT_PREFIX } from "../../../shared/artifact-comments";

const SELECTION_QUOTE_LIMIT = 60;

function excerptSelectionQuote(quote: string): string {
	if (quote.length <= SELECTION_QUOTE_LIMIT) return quote;
	let end = SELECTION_QUOTE_LIMIT;
	const last = quote.charCodeAt(end - 1);
	const next = quote.charCodeAt(end);
	if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end -= 1;
	return `${quote.slice(0, end).trimEnd()}…`;
}

/** An image's place shows on the image, so it has no label; the agent still gets every place in full. */
export function useCommentPlaceLabel() {
	const { t } = useTranslation();
	return useCallback((place: ArtifactCommentPlace): string | null => {
		switch (place.kind) {
			case "selection":
				return `“${excerptSelectionQuote(place.quote)}”`;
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

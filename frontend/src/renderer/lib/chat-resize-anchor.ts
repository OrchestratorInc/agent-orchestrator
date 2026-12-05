/**
 * Keeps the chat's bottom line in place across a viewport resize (a side panel
 * opening or closing reflows the text). The row at the bottom of the view is
 * anchored by its bottom edge, so the line by the composer stays put rather
 * than the one at the top.
 */

/** The offset at which to probe for the row at the bottom of the view. */
export function bottomAnchorProbe(scrollTop: number, clientHeight: number): number {
	return Math.max(scrollTop, scrollTop + clientHeight - 1);
}

/** How far the anchored row's bottom edge sits below the view's bottom. */
export function bottomAnchorOffset(rowEnd: number, scrollTop: number, clientHeight: number): number {
	return rowEnd - (scrollTop + clientHeight);
}

/** The scroll position that puts the anchored row's bottom edge back where it was. */
export function scrollTopForBottomAnchor(rowEnd: number, offset: number, clientHeight: number): number {
	return rowEnd - offset - clientHeight;
}

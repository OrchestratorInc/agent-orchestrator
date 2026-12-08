/**
 * The shortest the field's cap gets: about six lines, the composer's fixed cap
 * before it followed the window.
 */
export const COMPOSER_FIELD_MAX_FLOOR = 138;
/** Past this a tall tablet would hand most of its conversation to the draft. */
const FIELD_MAX_CEILING = 300;
/**
 * The share of the window a long draft may take before the field scrolls. On a
 * ~900pt phone that is about nine lines, with the keyboard up and some of the
 * conversation the prompt is written into still in view.
 */
const FIELD_MAX_WINDOW_SHARE = 0.22;

/** Where the field stops growing and starts scrolling, for a window this tall. */
export function composerFieldMaxHeight(windowHeight: number | undefined): number {
	if (!windowHeight || !Number.isFinite(windowHeight)) return COMPOSER_FIELD_MAX_FLOOR;
	const share = Math.round(windowHeight * FIELD_MAX_WINDOW_SHARE);
	return Math.min(FIELD_MAX_CEILING, Math.max(COMPOSER_FIELD_MAX_FLOOR, share));
}

/**
 * Whether the draft is long enough to offer the full-screen editor: three lines
 * or more. `contentHeight` is the field's native content size, which includes
 * its vertical padding, as its one-line resting height does.
 */
export function composerDraftIsLong(contentHeight: number, restingHeight: number, lineHeight: number): boolean {
	return contentHeight >= restingHeight + lineHeight * 2;
}

/**
 * A scrolling field's height, made a whole number of lines past its vertical
 * padding, to the nearest line. Typing at the end keeps the field scrolled to
 * its foot, so its top edge then falls between two lines rather than through
 * one, which left a line cut in half along the top of a long draft.
 */
export function snapFieldToLines(height: number, verticalPadding: number, lineHeight: number): number {
	if (!(lineHeight > 0)) return height;
	const lines = Math.max(1, Math.round((height - verticalPadding) / lineHeight));
	return Math.round(verticalPadding + lines * lineHeight);
}

/**
 * The tallest whole number of lines that fits in `room`, at least one: a field
 * with no padding of its own, this tall, never shows a line cut through at its
 * top or bottom edge while it sits at either end of its scroll.
 */
export function fieldLinesHeight(room: number, lineHeight: number): number {
	if (!(lineHeight > 0)) return room;
	return Math.floor(Math.max(1, Math.floor(room / lineHeight)) * lineHeight);
}

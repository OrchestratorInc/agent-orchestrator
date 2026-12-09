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
 * or more. `contentHeight` is the field's height, `verticalPadding` the part of
 * it that is not text. Counted in lines rather than from the field's resting
 * height, which is rounded up past one line; half a line of slack absorbs the
 * rounding of the measured height.
 */
export function composerDraftIsLong(contentHeight: number, verticalPadding: number, lineHeight: number): boolean {
	if (!(lineHeight > 0)) return false;
	return contentHeight - verticalPadding >= lineHeight * 2.5;
}

/**
 * The composer's draft, seen from the full-screen editor typing into it. The
 * editor's own keystrokes reach the composer a render later and come back in
 * order, possibly skipping some; `sent` lists those not yet back. A draft that
 * is one of them is an echo: drop it and everything sent before it. Any other
 * draft is the composer's own change (cleared after a send landed, a discarded
 * send given back), which the editor takes.
 */
export function composerDraftFromComposer(sent: readonly string[], draft: string): { sent: string[]; take: boolean } {
	const echo = sent.indexOf(draft);
	if (echo >= 0) return { sent: sent.slice(echo + 1), take: false };
	return { sent: [], take: true };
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
 * Which edges of a scrolling field have text hidden past them, from its scroll
 * offset, its content height (padding included, as both platforms report it)
 * and its own height. Text hidden by less than `slack`, the field's own
 * padding or a caret kept just short of the end, does not count.
 */
export function hiddenEdges(offset: number, contentHeight: number, viewHeight: number, slack: number): { above: boolean; below: boolean } {
	if (!(viewHeight > 0) || !(contentHeight > viewHeight)) return { above: false, below: false };
	return { above: offset > slack, below: contentHeight - viewHeight - offset > slack };
}

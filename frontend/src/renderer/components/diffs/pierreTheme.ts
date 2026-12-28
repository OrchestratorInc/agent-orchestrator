import type { TFunction } from "i18next";

// Pierre derives its canvas from the selected Shiki theme and injects that
// value inside its shadow root. Keep the theme's syntax colors, but use AO's
// own workspace canvas for the visible file and diff surfaces.
/** WASM highlighter: much faster than Shiki on large files and diffs. */
export const PIERRE_HIGHLIGHTER = "highlights";

export const AO_PIERRE_SURFACE_CSS = `
:host {
	--diffs-bg: var(--ao-file-canvas, var(--color-bg-primary));
}

/* Split diff with an inline composer open: the opposite side's annotation cell
   (no slot, so nothing mounted in it) reads as filler, like the empty side of a
   split hunk — Pierre's [data-content-buffer] stripes on the canvas instead of
   a solid grey block. */
[data-line-annotation][data-line-annotation]:not(:has(slot)) {
	--diffs-annotation-bg: var(--diffs-bg);
	background-image: repeating-linear-gradient(-45deg,
		transparent,
		transparent calc(3px * 1.414),
		var(--diffs-bg-buffer) calc(3px * 1.414),
		var(--diffs-bg-buffer) calc(4px * 1.414));
	background-size: 8px 8px;
	background-position: 5px 0;
	background-origin: border-box;
}

/* The row an open feedback composer mounts in (it has the slot) sits on the
   canvas, hovered or not, so the composer reads as a card on the code like the
   browser's comment box instead of a card on a grey band. */
[data-line-annotation][data-line-annotation]:has(slot) {
	--diffs-annotation-bg: var(--diffs-bg);
	--diffs-line-bg: var(--diffs-bg);
}
[data-gutter-buffer="annotation"][data-gutter-buffer] {
	--diffs-annotation-bg: var(--diffs-bg);
}
[data-expand-button]:focus-visible {
	outline: 2px solid var(--color-ring);
	outline-offset: -2px;
}

/* The gutter + (AO's line feedback button) sits in the line-number column's
   leading space, clear of both the code and the digits, so a drag that starts
   at the beginning of a line selects its text instead of pressing the +. */
[data-column-number][data-column-number][data-column-number],
[data-gutter-buffer][data-gutter-buffer][data-gutter-buffer] {
	padding-left: calc(1lh + 6px);
}
[data-gutter-utility-slot][data-gutter-utility-slot] {
	left: 2px;
	right: auto;
	justify-content: flex-start;
	align-items: center;
}
`;

/** A folded-lines row; the virtualized review is told the same height. */
export const CALM_SEPARATOR_HEIGHT_PX = 26;

// The PR view's calmer diff: a light tint and a coloured edge in place of solid
// green and red blocks with +/− marks, so the changed words and the code's own
// colours stand out. Pierre draws a deletion's edge dashed, so the two sides
// don't rest on colour alone.
export function pierreCalmCSS(t: TFunction): string {
	return `
:host {
	--diffs-dark-addition-color: #46c374;
	--diffs-dark-deletion-color: #dc4633;
	--diffs-bg-addition-override: light-dark(
		color-mix(in lab, var(--diffs-bg) 93%, var(--diffs-addition-base)),
		color-mix(in srgb, var(--diffs-bg) 88%, var(--diffs-addition-base)));
	--diffs-bg-deletion-override: light-dark(
		color-mix(in lab, var(--diffs-bg) 93%, var(--diffs-deletion-base)),
		color-mix(in srgb, var(--diffs-bg) 88%, var(--diffs-deletion-base)));
	--diffs-bg-addition-number-override: var(--diffs-bg-addition-override);
	--diffs-bg-deletion-number-override: var(--diffs-bg-deletion-override);
	--diffs-bg-addition-emphasis-override: rgb(from var(--diffs-addition-base) r g b / 0.26);
	--diffs-bg-deletion-emphasis-override: rgb(from var(--diffs-deletion-base) r g b / 0.26);
	--diffs-fg-number-addition-override: var(--diffs-fg-number);
	--diffs-fg-number-deletion-override: var(--diffs-fg-number);
	--diffs-bg-separator-override: color-mix(in lab, var(--diffs-bg) 97%, var(--diffs-fg));
}

/* Lines and gutter take the tint as given rather than mixing it in again. */
[data-line-type="change-addition"][data-line-type],
[data-line-type="change-deletion"][data-line-type] {
	--mix-light: 0%;
	--mix-dark: 0%;
}
[data-indicators="bars"] [data-line-type][data-column-number]::before {
	width: 3px;
}
[data-indicators="bars"] [data-line][data-line-type="change-deletion"]::before {
	content: "" / ${JSON.stringify(t("files.diff.removed"))};
}
[data-indicators="bars"] [data-line][data-line-type="change-addition"]::before {
	content: "" / ${JSON.stringify(t("files.status.added"))};
}
[data-separator][data-separator] {
	height: ${CALM_SEPARATOR_HEIGHT_PX}px;
	font-size: 11px;
}
[data-unified] [data-separator="line-info"] [data-separator-wrapper] {
	padding-inline-end: 0;
}
[data-unified] [data-separator="line-info"] [data-separator-content] {
	border-start-end-radius: 0;
	border-end-end-radius: 0;
}
[data-indicators="bars"] [data-gutter-utility-slot][data-gutter-utility-slot] {
	left: 6px;
}
/* No scrollbar under the code, hovered or not; a trackpad still scrolls it. */
[data-code]::-webkit-scrollbar-thumb {
	background-color: transparent;
}
`;
}

// Local Files diffs (the review list, the Files preview and centre file tabs):
// an inset line-number column, and the empty side of a split hunk keeps its
// line-number gutter on the canvas instead of painting a grey block. Cloud diffs
// use only the shared surface CSS above.
export const AO_PIERRE_FILES_REVIEW_CSS = `
/* Inset the line-number column so numbers sit in from the panel edge instead
   of lining up under the file header's chevron: a wider right-aligned column
   plus a little more leading space. */
:host {
	--diffs-min-number-column-width: 4ch;
}

[data-column-number][data-column-number],
[data-gutter-buffer][data-gutter-buffer] {
	padding-left: 3ch;
}

[data-gutter-buffer="buffer"][data-gutter-buffer] {
	--diffs-line-bg: var(--diffs-bg);
}
`;

// The Files review draws each file as a card: a hairline edge and rounded
// corners around the header and its diff. The edge is an overlay, not a border,
// so the card keeps the height the virtualized list worked out for it, and it
// sits above the sticky header, which would paint over an outline. clip, not
// hidden, so that header still sticks to the list's scroller.
export const AO_PIERRE_FILE_CARD_CSS = `
:host {
	position: relative;
	border-radius: var(--radius-lg);
	overflow: clip;
}
:host::after {
	content: "";
	position: absolute;
	inset: 0;
	z-index: 20;
	/* A shadow: the page's own reset zeroes a border on this pseudo-element. */
	box-shadow: inset 0 0 0 1px var(--color-border);
	border-radius: inherit;
	pointer-events: none;
}
`;

/**
 * Android's edge for chrome that floats over a scrolling page (the header
 * pills, the composer and its chips), in place of iOS's Liquid Glass: a soft
 * Material-style shadow rather than a drawn rim. On a dark page the surface's
 * own step off the page carries the edge; on a light one, where the white
 * surface meets an almost white page, the shadow does.
 */
export const FLOATING_SHADOW = "0px 1px 3px rgba(0, 0, 0, 0.14), 0px 6px 16px rgba(0, 0, 0, 0.12)";

/**
 * The same edge kept within a few dp, for the header pills: the bar's slots clip
 * what draws outside them, and the wide blur above showed as a hard grey box.
 */
export const FLOATING_SHADOW_TIGHT = "0px 1px 3px rgba(0, 0, 0, 0.16), 0px 0px 1px rgba(0, 0, 0, 0.12)";

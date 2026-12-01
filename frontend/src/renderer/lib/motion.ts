/**
 * The motion tokens for code that can't read CSS variables: framer-motion
 * transitions and the Web Animations API (`element.animate`). They mirror
 * `--duration-*` in styles/tokens.css and `--ease-*` in styles.css;
 * motion.test.ts fails if the two drift. Inline `style.transition` strings
 * use the CSS variables directly. See DESIGN.md §10.
 */
export const MOTION_MS = {
	/** Exits and overlay fades. */
	quick: 80,
	/** Hover, colour, icon and small opacity changes. */
	fast: 120,
	/** Small state changes, menus opening. */
	normal: 150,
	/** Entries: toasts, rows, accordions. */
	moderate: 200,
	/** Larger entries and fades, docks. */
	slow: 250,
	/** Sidebar and shell layout settling. */
	panel: 280,
} as const;

/** MOTION_MS in seconds, for framer-motion. */
export const MOTION_S = {
	quick: MOTION_MS.quick / 1000,
	fast: MOTION_MS.fast / 1000,
	normal: MOTION_MS.normal / 1000,
	moderate: MOTION_MS.moderate / 1000,
	slow: MOTION_MS.slow / 1000,
	panel: MOTION_MS.panel / 1000,
} as const;

/** Entry and exit: starts at once, settles softly. Never ease-in. */
export const EASE_OUT = [0.23, 1, 0.32, 1] as const;
/** Only for elements already on screen that move or morph. */
export const EASE_IN_OUT = [0.77, 0, 0.175, 1] as const;
/** The sidebar and shell panel's drawer settle. */
export const EASE_DRAWER = [0.32, 0.72, 0, 1] as const;

/** A bezier tuple as a CSS/Web Animations easing string. */
export function cssEase(curve: readonly [number, number, number, number]): string {
	return `cubic-bezier(${curve.join(", ")})`;
}

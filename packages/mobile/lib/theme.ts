// The app's palette. Orchestrate, the default, is desktop's: every colour below
// comes from packages/shared/theme/foundations.ts, and a named theme is derived
// from the shared catalog. Color = meaning, and the meanings are desktop's too:
//
//   neutral (accent) = interactive emphasis: primary actions, selected controls
//   blue             = a working agent (alive, running)
//   orange (coral)   = needs you, and warnings
//   amber            = in review: a review is pending or commented, or a limit is near
//   red              = failing / stuck / crashed / exited
//   green            = mergeable / passed / approved
//   purple           = merged, and nothing else
//   rose             = the agent is fixing failing checks
//   neutral (muted)  = idle, unknown and terminal states
//
// Links, selection and the cursor take the brand blue (`highlight`). A filled
// button never does, so it cannot be mistaken for a worker state.
//
// Two phone-only steps, each in one place:
//  - Surfaces sit one desktop step up and hairlines are stronger (see
//    `orchestrateRoles`): a phone has no pointer or sidebar to set a card apart, and
//    desktop's card step is too faint.
//  - A state colour that doesn't read as text on the page is pushed until it does
//    (see `deriveMobileTheme`). On Orchestrate that is light mode's amber and green.
//
// The terminal's ANSI ramp further down is the one exception: a terminal's 16
// colors are a compatibility surface owned by the agent TUIs, not part of this
// palette, and agents print in them by name.
//
// There is deliberately no exported `theme` const. A default would let a screen
// keep rendering dark while compiling cleanly; without one, `tsc` names every
// call site that still needs the hook.

import { foundations } from "../../shared/theme/foundations.generated";
import { DEFAULT_THEME_STYLE, getThemeDefinition, type ThemeStyle } from "../../shared/theme/palettes";
import { deriveMobileTheme, deriveTerminalTheme, orchestrateRoles, paletteRoles } from "./themeDerive";
import { font } from "./tokens";

export type Theme = {
	bgBase: string;
	bgColumn: string;
	bgSurface: string;
	bgElevated: string;
	bgElevatedHover: string;
	bgSubtle: string;

	textPrimary: string;
	textSecondary: string;
	textTertiary: string;
	textFaint: string;

	borderSubtle: string;
	borderDefault: string;
	borderStrong: string;

	/** Interactive emphasis. Deliberately hue-less — see the note at the top. */
	accent: string;
	accentTint: string;
	accentBorder: string;
	accentPressed: string;
	/**
	 * The theme's own accent, for links, text selection and the cursor: the brand
	 * blue on Orchestrate, a named theme's signature colour otherwise.
	 */
	highlight: string;
	/**
	 * Android's text-selection fill: the highlight, translucent so the selected
	 * text stays legible (iOS draws its own tint from `highlight`).
	 */
	selection: string;

	/** Needs you, and warnings. */
	orange: string;
	/** Working. */
	blue: string;
	/** In review. */
	amber: string;
	/** Failed or exited. */
	red: string;
	/** Ready. */
	green: string;
	/** Merged. */
	purple: string;
	/** The agent is fixing failing checks. */
	validating: string;

	tintOrange: string;
	tintBlue: string;
	tintAmber: string;
	tintRed: string;
	tintGreen: string;
	tintPurple: string;

	/** Ink on a filled accent surface (primary button, send, mic). */
	onAccent: string;
	/** Ink on a filled `red` surface (the recording mic): white, as the system draws it. */
	onDestructive: string;
	/**
	 * Ink, text included, on a filled `green` or `purple` surface (the success
	 * button, the merge track): white where it reads, dark on a dark theme's pale
	 * fills.
	 */
	onStatus: string;
	/** Scrim behind modals. */
	scrim: string;

	fontMono: string;
};

export const darkTheme: Theme = deriveMobileTheme(orchestrateRoles("dark"), "dark", font.mono);
export const lightTheme: Theme = deriveMobileTheme(orchestrateRoles("light"), "light", font.mono);

export type ColorScheme = "light" | "dark";

// Derived palettes are cached so each (style, scheme) pair keeps one identity:
// useThemedStyles memoises on the theme object, and a fresh object per render
// would rebuild every stylesheet.
const derivedThemes = new Map<string, Theme>();

/**
 * The palette to render. `style` is a named theme from the shared catalog
 * (packages/shared/theme/palettes.ts); the default, Orchestrate, comes from
 * desktop's foundations.
 */
export function themeFor(scheme: ColorScheme, style: ThemeStyle = DEFAULT_THEME_STYLE): Theme {
	if (style === DEFAULT_THEME_STYLE) return scheme === "light" ? lightTheme : darkTheme;
	const key = `${style}:${scheme}`;
	let theme = derivedThemes.get(key);
	if (!theme) {
		theme = deriveMobileTheme(paletteRoles(getThemeDefinition(style)[scheme], scheme), scheme, font.mono);
		derivedThemes.set(key, theme);
	}
	return theme;
}

// ---- Terminal --------------------------------------------------------------

// The terminal's own ramp, kept apart from the product palette: agent TUIs own
// the semantic meaning of the ANSI slots, so a red from a test runner must not
// be redefined by our "failing" red. Values ported from the desktop's
// frontend/src/renderer/lib/terminal-themes.ts + tokens.css.
export type TerminalTheme = {
	background: string;
	foreground: string;
	cursor: string;
	black: string;
	red: string;
	green: string;
	yellow: string;
	blue: string;
	magenta: string;
	cyan: string;
	white: string;
	brightBlack: string;
	brightRed: string;
	brightGreen: string;
	brightYellow: string;
	brightBlue: string;
	brightMagenta: string;
	brightCyan: string;
	brightWhite: string;
};

const darkTerminal: TerminalTheme = {
	background: foundations.dark.background.hex,
	foreground: "#d6d6d6",
	cursor: foundations.dark["color-status-working"].hex,
	// Collapsed into the background on purpose, so a TUI that fills a row with
	// "black" draws an invisible band instead of a bar. Agent TUIs use this slot
	// only as a fill — as a foreground it would be unreadable on their own dark
	// canvas — so nothing legitimate is lost, and the user's submitted prompt sits
	// on the terminal background in both themes rather than in a black stripe.
	black: foundations.dark.background.hex,
	red: "#f05d5e",
	green: "#44c97a",
	yellow: "#e5c34b",
	blue: "#5b9cff",
	magenta: "#c678dd",
	cyan: "#56b6c2",
	white: "#d7dae0",
	brightBlack: "#7f8792",
	brightRed: "#ff7b7c",
	brightGreen: "#62df91",
	brightYellow: "#f2d66d",
	brightBlue: "#79b1ff",
	brightMagenta: "#d99aee",
	brightCyan: "#79d4df",
	brightWhite: "#f4f5f7",
};

const lightTerminal: TerminalTheme = {
	background: foundations.light.background.hex,
	foreground: "#3d3d3d",
	// The foreground, as on desktop: a hue blinks as a low-contrast wash on light.
	cursor: "#3d3d3d",
	// See the dark palette: same reasoning, and the reason the prompt band was a
	// stark black bar on a light canvas.
	black: foundations.light.background.hex,
	red: "#a13c37",
	green: "#2e6b3e",
	yellow: "#87660f",
	blue: "#3b5aa6",
	magenta: "#7b5799",
	cyan: "#3d7a7a",
	white: "#666d75",
	brightBlack: "#4c535b",
	brightRed: "#7e3330",
	brightGreen: "#265231",
	brightYellow: "#6b5108",
	brightBlue: "#31487f",
	brightMagenta: "#5f4476",
	brightCyan: "#316061",
	brightWhite: "#24292f",
};

export function terminalTheme(scheme: ColorScheme, style: ThemeStyle = DEFAULT_THEME_STYLE): TerminalTheme {
	if (style === DEFAULT_THEME_STYLE) return scheme === "light" ? lightTerminal : darkTerminal;
	return deriveTerminalTheme(getThemeDefinition(style)[scheme], scheme);
}

// ---- Status vocabulary -----------------------------------------------------

// AO's attention levels, in urgency order. Drives the board sections.
export type AttentionLevel = "merge" | "action" | "respond" | "review" | "pending" | "working" | "done";

export type AttentionMeta = { label: string; color: string; tint: string; order: number };

export function attentionMetaFor(t: Theme): Record<string, AttentionMeta> {
	return {
		merge: { label: "Ready to merge", color: t.green, tint: t.tintGreen, order: 0 },
		action: { label: "Needs you", color: t.orange, tint: t.tintOrange, order: 1 },
		respond: { label: "Needs you", color: t.orange, tint: t.tintOrange, order: 1 },
		review: { label: "Review", color: t.red, tint: t.tintRed, order: 2 },
		pending: { label: "In review", color: t.amber, tint: t.tintAmber, order: 3 },
		working: { label: "Working", color: t.blue, tint: t.tintBlue, order: 4 },
		done: { label: "Done", color: t.textTertiary, tint: t.bgSubtle, order: 5 },
	};
}

export type StatusVisual = { color: string; label: string; breathing?: boolean };

// One status maps to one dot color and short label. The colors are desktop's
// `sessionStatusStyles` (packages/product-ui/src/session-presentation.ts).
export function statusVisual(t: Theme, status?: string | null): StatusVisual {
	switch (status) {
		case "spawning":
			return { color: t.textSecondary, label: "Starting" };
		case "working":
			return { color: t.blue, label: "Working", breathing: true };
		case "detecting":
			return { color: t.blue, label: "Detecting", breathing: true };
		case "needs_input":
			return { color: t.orange, label: "Needs input" };
		case "changes_requested":
			return { color: t.orange, label: "Changes requested" };
		// Unresolved comments from a non-blocking review (not a formal
		// changes-requested decision) -- see agent-orchestrator#5765.
		case "commented":
			return { color: t.amber, label: "Commented" };
		case "stuck":
			return { color: t.red, label: "Stuck" };
		case "errored":
			return { color: t.red, label: "Crashed" };
		case "ci_failed":
			return { color: t.red, label: "CI failed" };
		case "pr_open":
			return { color: t.amber, label: "PR open" };
		case "review_pending":
			return { color: t.amber, label: "Review pending" };
		case "approved":
			return { color: t.green, label: "Approved" };
		case "mergeable":
			return { color: t.green, label: "Ready" };
		// Merged used to drop out of the success hue into the same muted grey as
		// "done" and "killed", which made a landed pull request look like a session
		// that had merely switched off. It has its own hue now: one state, one colour.
		case "merged":
			return { color: t.purple, label: "Merged" };
		case "done":
			return { color: t.green, label: "Done" };
		case "idle":
			return { color: t.textTertiary, label: "Idle" };
		// Without these four the wire value leaks into the UI verbatim — the board
		// was rendering a literal "no_signal". Labels from desktop's
		// sessionStatusViews so the two apps say the same words.
		case "no_signal":
			return { color: t.textTertiary, label: "No signal" };
		case "exited":
			return { color: t.red, label: "Exited" };
		case "draft":
			return { color: t.amber, label: "Draft PR" };
		case "unknown":
			return { color: t.textTertiary, label: "Unknown status" };
		case "cleanup":
			return { color: t.textTertiary, label: "Cleanup" };
		case "killed":
		case "terminated":
			return { color: t.textFaint, label: "Terminated" };
		default:
			return { color: t.textTertiary, label: status ?? "unknown" };
	}
}

/**
 * `ao app highlight` targets: named parts of the desktop app an agent may
 * outline, each marked in the renderer with `data-ao-target`. Named rather than
 * selectors so a redesign cannot break an agent's prompt. The daemon
 * (service/browser) and the CLI keep the same list.
 */
export const APP_HIGHLIGHT_TARGETS = ["add-project", "new-session", "new-chat", "board", "settings-agents", "mobile-pair", "cloud-sign-in"] as const;
export type AppHighlightTarget = (typeof APP_HIGHLIGHT_TARGETS)[number];

/** What the agent hears back: drawn, or that part of the app is not on screen. */
export type AppHighlightReply = "shown" | "not_visible";

export const APP_HIGHLIGHT_NOTE_MAX = 80;

/** The renderer's entry point, called from Electron main with executeJavaScript. */
export const APP_HIGHLIGHT_GLOBAL = "__aoAppHighlight";

export function isAppHighlightTarget(value: unknown): value is AppHighlightTarget {
	return typeof value === "string" && (APP_HIGHLIGHT_TARGETS as readonly string[]).includes(value);
}

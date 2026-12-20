import type { WebContents } from "electron";
import { APP_HIGHLIGHT_GLOBAL, APP_HIGHLIGHT_NOTE_MAX, isAppHighlightTarget, type AppHighlightReply } from "../../shared/app-highlight";
import { browserError } from "./utils";

/**
 * Runs `ao app highlight` in the app window: the renderer draws the outline
 * and answers at once whether its target is on screen. The outline's own
 * lifetime (clicked or timed out) is the renderer's to report. A renderer that
 * has not registered the entry point yet counts as not visible.
 */
export async function runAppHighlight(contents: Pick<WebContents, "executeJavaScript">, sessionId: string, args: Record<string, unknown>): Promise<{ outcome: AppHighlightReply }> {
	const { target, note } = args;
	if (!isAppHighlightTarget(target)) throw browserError("INVALID_ARGUMENT", "Unknown app highlight target");
	if (note !== undefined && (typeof note !== "string" || [...note].length > APP_HIGHLIGHT_NOTE_MAX)) {
		throw browserError("INVALID_ARGUMENT", `note must be text of at most ${APP_HIGHLIGHT_NOTE_MAX} characters`);
	}
	// All three are strings; JSON.stringify quotes them as literals. The
	// session id only tells the renderer which session asked (for telemetry).
	const call = `(window.${APP_HIGHLIGHT_GLOBAL} ? window.${APP_HIGHLIGHT_GLOBAL}(${JSON.stringify(target)}, ${JSON.stringify(note ?? "")}, ${JSON.stringify(sessionId)}) : "not_visible")`;
	const reply: unknown = await contents.executeJavaScript(call, true);
	return { outcome: reply === "shown" ? "shown" : "not_visible" };
}

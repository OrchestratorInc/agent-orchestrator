/**
 * Main → renderer: the person used a session's Browser tab (a key, a click, a
 * scroll in its page). The page is a native view, so the renderer's own input
 * listeners never see it. The payload is the browser session's id, which is
 * the AO session's id.
 */
export const BROWSER_INPUT_ACTIVITY_CHANNEL = "browser:inputActivity";

/** At most one signal per session in this interval: it only says "in use". */
export const BROWSER_INPUT_ACTIVITY_THROTTLE_MS = 30_000;

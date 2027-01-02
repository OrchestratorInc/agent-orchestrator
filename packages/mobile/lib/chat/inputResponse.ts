import type { InputResponse } from "./types";

/** What a request for input was answered with, as the daemon keeps it and Cloud sends it. */
export function readInputResponse({ action, content }: Record<string, unknown>): InputResponse | undefined {
	if (action !== "accept" && action !== "decline" && action !== "cancel") return undefined;
	return action === "accept" && content && typeof content === "object" && !Array.isArray(content) ? { action, content: content as Record<string, unknown> } : { action };
}

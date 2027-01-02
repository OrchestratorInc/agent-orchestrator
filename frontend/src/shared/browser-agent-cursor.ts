export const AGENT_CURSOR_CHANNEL = "browser:agentCursor";
export const AGENT_CURSOR_HOST_ATTRIBUTE = "data-ao-agent-cursor";

/**
 * Messages from main to a page's cursor overlay (`agent-cursor-overlay.ts`).
 * Every message carries a monotonic `seq` so stale or replayed events are dropped.
 * Coordinates are in the page's CSS viewport.
 */
export type AgentCursorEvent =
	| { seq: number; kind: "move" | "down" | "up"; x: number; y: number }
	| { seq: number; kind: "clear" }
	| { seq: number; kind: "fade" }
	| { seq: number; kind: "suspend"; hidden: boolean };

import type { ServerConfig } from "../config";
import { isQuickTunnelHost } from "../staleTunnel";

/**
 * How often the chat screen should re-read its conversation, or null to rely
 * on the event stream.
 *
 * The screen normally loads once and lets the stream push updates. That breaks
 * over a Cloudflare quick tunnel: measured, the body is forwarded in ~128 KB
 * chunks, so a few-hundred-byte chat event is never pushed through and the
 * conversation never updates — a reply the agent produced in two seconds went
 * unseen for over a minute.
 *
 * Speeding up the app's main poll did not help, because that one refreshes the
 * session list rather than the conversation.
 *
 * A stopgap for the same reason as the main poll: it costs battery and data,
 * and applies only while a quick tunnel is in use; a named tunnel streams.
 *
 * See docs/adr/0004-cloudflare-tunnel-for-remote-mobile-access.md: carrying
 * conversation events over the mux WebSocket removes it.
 */
export const CONVERSATION_POLL_MS = 2_000;

export function conversationPollIntervalFor(cfg: ServerConfig | null): number | null {
	return cfg?.endpointKind === "tunnel" && isQuickTunnelHost(cfg.host) ? CONVERSATION_POLL_MS : null;
}

/**
 * How often an open chat reads its settings and the agent's options again. The
 * daemon announces neither change (the agent's options live in memory, and
 * the settings column has no change trigger), so a mode switched on the
 * desktop or by the agent would otherwise show stale until the chat reopened.
 * The desktop polls the options at the same pace.
 */
export const TURN_SETTINGS_POLL_MS = 5_000;

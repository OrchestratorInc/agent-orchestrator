import { excerptDraftText } from "./responseQuotes";
import type { ChatExcerpt } from "./types";

/*
 * Claude Code's Ultracode: a switch over the effort slider, apart from the
 * level. Claude Code turns it on for a turn when the message names it, so a
 * message asking for it starts "Ultracode:" (desktop's withUltracode).
 */

/** The one agent with Ultracode. */
export const ULTRACODE_HARNESS = "claude-code";

/**
 * Whether a chat offers Ultracode: Claude Code on a machine of the user's own.
 * Orchestrator Cloud's chats have none, as on desktop.
 */
export function offersUltracode(harness: string | undefined, local = true): boolean {
	return local && harness === ULTRACODE_HARNESS;
}

/**
 * Where a conversation's Ultracode is kept on the phone: the daemon has no
 * field for it. `machine` is the store's machine identity, as the chat keys
 * its draft, so a New task can turn it on for the chat it opens.
 */
export function ultracodeKey(machine: string, sessionId: string): string {
	return `ao.chat.ultracode.${machine}.${sessionId}`;
}

/** The message as sent with Ultracode on: named once, at its start. */
export function withUltracode(text: string): string {
	return /\bultracode\b/i.test(text) ? text : `Ultracode:\n${text}`;
}

/**
 * Whether a retried send, recorded as the draft it was typed as
 * (`retriedDraft`, without Ultracode's prefix), was this reply. Exact: a draft
 * changed since, even to or from the prefix's words, is kept.
 */
export function isSentDraft(typedDraft: string, reply: string, excerpts?: readonly ChatExcerpt[]): boolean {
	return excerptDraftText(reply, excerpts) === typedDraft;
}

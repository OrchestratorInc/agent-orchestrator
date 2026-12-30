import { activateChatDraftScope, readChatSessionDraft, writeChatComposerText, type ChatDraftScope } from "./chat-drafts";
import { sessionUiKey } from "./hosts";

const kept = new Map<string, string>();

type DraftSession = { id: string; createdAt?: string };

function draftScope(session: DraftSession, hostId?: string): ChatDraftScope {
	const sessionId = sessionUiKey(session.id, hostId);
	return { sessionId, incarnation: session.createdAt ?? sessionId };
}

/**
 * Puts a terminal's unsent text in its session's chat message box, after anything already there, and reports whether it
 * is saved. Asked again with text edited since, it replaces what it put there.
 */
export function keepTerminalDraft(session: DraftSession, text: string, hostId?: string): boolean {
	const scope = draftScope(session, hostId);
	if (!activateChatDraftScope(scope).ok) return false;
	const before = readChatSessionDraft(scope).composer.text;
	const last = kept.get(scope.sessionId);
	const own = last !== undefined && before.endsWith(last) ? before.slice(0, before.length - last.length) : before && `${before}\n\n`;
	if (!writeChatComposerText(scope, own + text).ok) return false;
	kept.set(scope.sessionId, text);
	return true;
}

/** Hands kept text on to the session that took the terminal's place. */
export function moveTerminalDraft(from: DraftSession, to: DraftSession, hostId?: string): void {
	const scope = draftScope(from, hostId);
	const text = kept.get(scope.sessionId);
	if (text !== undefined && keepTerminalDraft(to, text, hostId)) writeChatComposerText(scope, "");
	kept.delete(scope.sessionId);
}

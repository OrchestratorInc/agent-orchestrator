import type { ConversationMenuAction, ConversationMenuGroup } from "./conversationMenuModel";
import type { PickerOption } from "../NativePickerList";
import type { ConversationSnapshot } from "./types";

/** The conversation's context window, token counts and account limits, kept current while the sheet is up. */
export type ConversationUsageEntry = {
	kind: "conversation-usage";
	sessionTitle: string;
	snapshot: ConversationSnapshot;
	/** Calls back at once with the latest snapshot, then on every change. */
	subscribeSnapshot(listener: (snapshot: ConversationSnapshot) => void): () => void;
};

/** The conversation's actions sheet, kept current while it is up: a running action says so, and one that can run again comes back. */
export type ConversationActionsEntry = {
	kind: "conversation-actions";
	title: string;
	groups: readonly ConversationMenuGroup[];
	/** Calls back at once with the latest groups, then on every change. */
	subscribeGroups(listener: (groups: readonly ConversationMenuGroup[]) => void): () => void;
	onSelect(action: ConversationMenuAction): void;
};

/** The machine's accounts for the agent, to move a session to or start a task on. */
export type AccountPickerEntry = {
	kind: "account-picker";
	subtitle: string;
	options: PickerOption[];
	selected: string;
	/** Calls back at once with the latest rows and pick, then on every change (usage read again, an account signed out). */
	subscribe?(listener: (state: AccountPickerState) => void): () => void;
	onSelect(accountId: string): void;
};

export type AccountPickerState = { options: PickerOption[]; selected: string };

/**
 * The composer's draft, opened full screen for a long prompt. The editor writes
 * every change straight back to the composer, so the draft, its saving and its
 * send all stay the composer's own.
 */
export type ComposerEditorEntry = {
	kind: "composer-editor";
	initialText: string;
	placeholder: string;
	sendLabel: string;
	/** Quotes or attachments go with it, so an empty text can still be sent. */
	canSendEmpty: boolean;
	onChange(text: string): void;
	onSend(): void;
	/** The editor is gone; `cursor` is where its caret last was. */
	onClosed(cursor: number): void;
};

export type ChatSheetEntry =
	| ConversationActionsEntry
	| AccountPickerEntry
	| ConversationUsageEntry
	| ComposerEditorEntry;

const entries = new Map<string, ChatSheetEntry>();
let sequence = 0;

export function parkChatSheet<T extends ChatSheetEntry>(entry: T): string {
	const key = `chat-sheet-${++sequence}`;
	entries.set(key, entry);
	return key;
}

export function readChatSheet(key?: string): ChatSheetEntry | undefined { return key ? entries.get(key) : undefined; }
export function releaseChatSheet(key?: string): void { if (key) entries.delete(key); }
export function resetChatSheets(): void { entries.clear(); sequence = 0; }

export function chatSheetRoute(entry: ChatSheetEntry) {
	const sheetKey = parkChatSheet(entry);
	const pathname = {
		"conversation-usage": "/sheets/conversation-usage",
		"account-picker": "/sheets/account",
		// Outside sheets/ for its own options: iOS bars it, the other sheets do not.
		"conversation-actions": "/conversation-actions",
		"composer-editor": "/composer-editor",
	}[entry.kind];
	return { pathname, params: { sheetKey } } as const;
}

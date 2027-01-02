import type { MessageBoxSyncOptions } from "electron";
import {
	type ChatDraftDialogCopy,
	type ChatDraftBoundaryKind,
} from "../shared/chat-draft-risk";

export function chatDraftUnloadDialog(
	copy: ChatDraftDialogCopy,
): MessageBoxSyncOptions {
	return {
		type: "warning",
		title: copy.title,
		message: copy.message,
		detail: copy.detail,
		buttons: [copy.stay, copy.leave],
		defaultId: 0,
		cancelId: 0,
		noLink: true,
	};
}

export function confirmUnsafeChatDraftLeave(
	risks: readonly ChatDraftBoundaryKind[],
	showMessageBoxSync: (options: MessageBoxSyncOptions) => number,
	copy: ChatDraftDialogCopy | undefined,
): boolean {
	return risks.length === 0 || Boolean(copy && showMessageBoxSync(chatDraftUnloadDialog(copy)) === 1);
}

export function shouldPreventUnsafeChatDraftClose(
	risks: readonly ChatDraftBoundaryKind[],
	alreadyConfirmed: boolean,
	showMessageBoxSync: (options: MessageBoxSyncOptions) => number,
	copy: ChatDraftDialogCopy | undefined,
): boolean {
	if (risks.length === 0 || alreadyConfirmed) return false;
	return !confirmUnsafeChatDraftLeave(risks, showMessageBoxSync, copy);
}

export type ChatDraftQuitTeardownState = {
	agentQuitCleanupComplete: boolean;
	agentQuitCleanupInProgress: boolean;
	browserQuitRequested: boolean;
};

export function isChatDraftQuitTeardownActive(state: ChatDraftQuitTeardownState): boolean {
	return state.agentQuitCleanupComplete || state.agentQuitCleanupInProgress || state.browserQuitRequested;
}

export function shouldBypassChatDraftWindowCloseGate(
	state: ChatDraftQuitTeardownState & {
		systemSessionEnding: boolean;
		chatDraftQuitConfirmed: boolean;
		chatDraftWindowCloseConfirmed: boolean;
	},
): boolean {
	return (
		state.systemSessionEnding ||
		state.chatDraftQuitConfirmed ||
		state.chatDraftWindowCloseConfirmed ||
		isChatDraftQuitTeardownActive(state)
	);
}

export const CHAT_DRAFT_FLUSH_TIMEOUT_MS = 1_000;

export function createChatDraftFlushGate(deps: {
	requestFlush: (requestId: number) => boolean;
	onTimeout?(): void;
	setTimeout?: (callback: () => void, ms: number) => unknown;
	clearTimeout?: (handle: unknown) => void;
	timeoutMs?: number;
}) {
	const setTimer = deps.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
	const clearTimer = deps.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	const timeoutMs = deps.timeoutMs ?? CHAT_DRAFT_FLUSH_TIMEOUT_MS;
	let nextRequestId = 0;
	let pending: { requestId: number; resume: () => void; timer: unknown } | null = null;
	let bypassPending = false;
	let bypassingSync = false;

	const finishPending = (): void => {
		const active = pending;
		if (!active) return;
		pending = null;
		if (active.timer !== undefined) clearTimer(active.timer);
		bypassPending = true;
		bypassingSync = true;
		try {
			active.resume();
		} finally {
			bypassingSync = false;
		}
	};

	return {
		intercept(resume: () => void): boolean {
			if (bypassingSync) {
				bypassPending = false;
				return false;
			}
			if (bypassPending) {
				bypassPending = false;
				return false;
			}
			if (pending) {
				pending.resume = resume;
				return true;
			}
			const requestId = ++nextRequestId;
			const entry: { requestId: number; resume: () => void; timer: unknown } = {
				requestId,
				resume,
				timer: undefined,
			};
			pending = entry;
			let sent = false;
			try {
				sent = deps.requestFlush(requestId);
			} catch {
				if (pending === entry) pending = null;
				return false;
			}
			if (!sent) {
				if (pending === entry) pending = null;
				return false;
			}
			if (pending === entry) {
				entry.timer = setTimer(() => {
					if (pending !== entry) return;
					deps.onTimeout?.();
					finishPending();
				}, timeoutMs);
			}
			return true;
		},
		matches(requestId: number): boolean {
			return pending?.requestId === requestId;
		},
		resolve(requestId: number): void {
			if (pending?.requestId !== requestId) return;
			finishPending();
		},
		abort(): void {
			finishPending();
		},
		reset(): void {
			if (pending) {
				if (pending.timer !== undefined) clearTimer(pending.timer);
				pending = null;
			}
			bypassPending = false;
		},
	};
}

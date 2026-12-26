// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
	CHAT_DRAFT_FLUSH_TIMEOUT_MS,
	chatDraftUnloadDialog,
	confirmUnsafeChatDraftLeave,
	createChatDraftFlushGate,
	isChatDraftQuitTeardownActive,
	shouldBypassChatDraftWindowCloseGate,
	shouldPreventUnsafeChatDraftClose,
} from "./chat-draft-unload";
import { createDesktopQuitController } from "./desktop-quit";
import type { ChatDraftBoundaryKind } from "../shared/chat-draft-risk";

const copy = { title: "Brouillon", message: "Non enregistré", detail: "Copiez le brouillon avant de partir.", stay: "Rester", leave: "Quitter quand même" };

function createMacQuitHarness(initialRisks: ChatDraftBoundaryKind[] = []) {
	const flushRequests: number[] = [];
	const gate = createChatDraftFlushGate({
		requestFlush: (requestId) => {
			flushRequests.push(requestId);
			return true;
		},
	});
	let risks: ChatDraftBoundaryKind[] = [...initialRisks];
	let chatDraftQuitConfirmed = false;
	let chatDraftWindowCloseConfirmed = false;
	let agentQuitCleanupComplete = false;
	let agentQuitCleanupInProgress = false;
	let browserQuitRequested = false;
	let browserCleanupComplete = false;
	let trayAlive = true;
	let windowOpen = true;
	let quitCompleted = false;
	let finishPhase1: (() => void) | undefined;
	let finishPhase2: (() => void) | undefined;
	const showDialog = vi.fn(() => 0);

	const teardownState = () => ({
		agentQuitCleanupComplete,
		agentQuitCleanupInProgress,
		browserQuitRequested,
	});

	const desktopQuit = createDesktopQuitController({
		platform: "darwin",
		hasTray: () => trayAlive && !browserQuitRequested,
		isUpdateRestartRequested: () => false,
		hasWindow: () => windowOpen,
		closeWindow: () => closeMainWindow(),
		hideDock: vi.fn(),
		quit: () => appQuit(),
		externalQuitStarted: vi.fn(),
		exit: vi.fn(),
	});

	const closeMainWindow = (): boolean => {
		if (!windowOpen) return true;
		const quitTeardownState = teardownState();
		const quitTeardownActive = isChatDraftQuitTeardownActive(quitTeardownState);
		if (
			!shouldBypassChatDraftWindowCloseGate({
				...quitTeardownState,
				systemSessionEnding: false,
				chatDraftQuitConfirmed,
				chatDraftWindowCloseConfirmed,
			}) &&
			gate.intercept(() => {
				closeMainWindow();
			})
		) {
			return false;
		}
		if (shouldPreventUnsafeChatDraftClose(
			risks,
			quitTeardownActive || chatDraftQuitConfirmed || chatDraftWindowCloseConfirmed,
			showDialog,
			copy,
		)) {
			desktopQuit.windowCloseCanceled();
			return false;
		}
		if (risks.length > 0 && !quitTeardownActive) chatDraftWindowCloseConfirmed = true;
		windowOpen = false;
		desktopQuit.windowClosed();
		return true;
	};

	const appQuit = () => {
		const quitTeardownActive = isChatDraftQuitTeardownActive(teardownState());
		if (
			!chatDraftQuitConfirmed &&
			!quitTeardownActive &&
			gate.intercept(() => appQuit())
		) {
			return;
		}
		if (desktopQuit.handleBeforeQuit({ preventDefault: vi.fn() })) return;
		if (!quitTeardownActive && risks.length > 0 && !chatDraftQuitConfirmed) {
			if (confirmUnsafeChatDraftLeave(risks, showDialog, copy)) {
				chatDraftQuitConfirmed = true;
				appQuit();
			} else {
				desktopQuit.cancelQuit();
			}
			return;
		}
		if (!agentQuitCleanupComplete) {
			if (!agentQuitCleanupInProgress) {
				agentQuitCleanupInProgress = true;
				finishPhase1 = () => {
					agentQuitCleanupComplete = true;
					agentQuitCleanupInProgress = false;
					appQuit();
				};
			}
			return;
		}
		browserQuitRequested = true;
		trayAlive = false;
		if (!browserCleanupComplete) {
			finishPhase2 = () => {
				browserCleanupComplete = true;
				appQuit();
			};
			return;
		}
		if (closeMainWindow()) quitCompleted = true;
	};

	return {
		flushRequests,
		gate,
		desktopQuit,
		showDialog,
		closeMainWindow,
		finishPhase1: () => finishPhase1?.(),
		finishPhase2: () => finishPhase2?.(),
		resetQuitConfirmationWithRisks: (next: ChatDraftBoundaryKind[]) => {
			chatDraftQuitConfirmed = false;
			risks = [...next];
		},
		state: () => ({
			agentQuitCleanupComplete,
			agentQuitCleanupInProgress,
			browserQuitRequested,
			trayAlive,
			windowOpen,
			quitCompleted,
			teardownActive: isChatDraftQuitTeardownActive(teardownState()),
		}),
	};
}

describe("native Chat draft unload confirmation", () => {
	it("uses localized renderer copy and keeps the app open by default", () => {
		const stay = vi.fn(() => 0);
		const leave = vi.fn(() => 1);
		const risks = ["persistence-failed", "pending-attachments"] as const;
		expect(confirmUnsafeChatDraftLeave(risks, stay, copy)).toBe(false);
		expect(confirmUnsafeChatDraftLeave(risks, leave, copy)).toBe(true);
		expect(stay).toHaveBeenCalledWith({ type: "warning", title: copy.title, message: copy.message, detail: copy.detail, buttons: [copy.stay, copy.leave], defaultId: 0, cancelId: 0, noLink: true });
	});

	it("only blocks close for volatile state that has not been explicitly discarded", () => {
		const show = vi.fn(() => 0);
		expect(shouldPreventUnsafeChatDraftClose(["persistence-failed"], false, show, copy)).toBe(true);
		expect(shouldPreventUnsafeChatDraftClose([], false, show, copy)).toBe(false);
		expect(shouldPreventUnsafeChatDraftClose(["persistence-failed"], true, show, copy)).toBe(false);
		expect(show).toHaveBeenCalledTimes(1);
	});

	it("does not discard volatile state if localized dialog copy is missing", () => {
		const show = vi.fn();
		expect(confirmUnsafeChatDraftLeave(["persistence-failed"], show, undefined)).toBe(false);
		expect(show).not.toHaveBeenCalled();
		expect(chatDraftUnloadDialog(copy).defaultId).toBe(0);
	});

	it("flushes buffered drafts before approving Close Window and blocks close when the flush fails", () => {
		const requests: number[] = [];
		const gate = createChatDraftFlushGate({
			requestFlush: (requestId) => {
				requests.push(requestId);
				return true;
			},
		});
		let risks: ChatDraftBoundaryKind[] = [];
		const show = vi.fn(() => 0);
		let closed = false;
		const closeWindow = () => {
			if (gate.intercept(closeWindow)) return;
			if (shouldPreventUnsafeChatDraftClose(risks, false, show, copy)) return;
			closed = true;
		};

		closeWindow();
		expect(closed).toBe(false);
		expect(show).not.toHaveBeenCalled();
		expect(requests).toEqual([1]);

		// Repeated Close Window while flush is in flight coalesces cleanly.
		closeWindow();
		expect(requests).toEqual([1]);

		risks = ["persistence-failed"];
		expect(gate.matches(1)).toBe(true);
		gate.resolve(1);
		expect(show).toHaveBeenCalledTimes(1);
		expect(closed).toBe(false);

		// Staying re-arms the flush gate for a later Close Window attempt.
		closeWindow();
		expect(requests).toEqual([1, 2]);
		risks = [];
		gate.resolve(2);
		expect(closed).toBe(true);
	});

	it("releases Close Window if the renderer flush times out or aborts", () => {
		vi.useFakeTimers();
		try {
			const gate = createChatDraftFlushGate({ requestFlush: () => true });
			let closed = false;
			const closeWindow = () => {
				if (gate.intercept(closeWindow)) return;
				closed = true;
			};

			closeWindow();
			expect(closed).toBe(false);
			vi.advanceTimersByTime(CHAT_DRAFT_FLUSH_TIMEOUT_MS);
			expect(closed).toBe(true);

			closed = false;
			closeWindow();
			expect(closed).toBe(false);
			gate.abort();
			expect(closed).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("preserves full macOS Quit Completely when final app.quit closes the window after async cleanup", () => {
		const h = createMacQuitHarness();

		h.desktopQuit.quitCompletely();
		expect(h.flushRequests).toEqual([1]);
		expect(h.state()).toMatchObject({ agentQuitCleanupInProgress: false, quitCompleted: false });

		h.gate.resolve(1);
		expect(h.state()).toMatchObject({ agentQuitCleanupInProgress: true, windowOpen: true, quitCompleted: false });

		h.finishPhase1();
		expect(h.state()).toMatchObject({ agentQuitCleanupComplete: true, browserQuitRequested: true, trayAlive: false, quitCompleted: false });

		h.finishPhase2();
		expect(h.flushRequests).toEqual([1]);
		expect(h.showDialog).not.toHaveBeenCalled();
		expect(h.state()).toMatchObject({ windowOpen: false, quitCompleted: true });
	});

	it("keeps guarding window closes when Quit Completely is cancelled, and bypasses final close even if confirmation resets during teardown", () => {
		const h = createMacQuitHarness(["persistence-failed"]);

		h.desktopQuit.quitCompletely();
		h.gate.resolve(1);
		expect(h.showDialog).toHaveBeenCalledTimes(1);
		expect(h.state()).toMatchObject({ windowOpen: true, quitCompleted: false, teardownActive: false });

		h.closeMainWindow();
		expect(h.flushRequests).toEqual([1, 2]);
		h.gate.resolve(2);
		expect(h.showDialog).toHaveBeenCalledTimes(2);
		expect(h.state().windowOpen).toBe(true);

		h.showDialog.mockReturnValueOnce(1);
		h.desktopQuit.quitCompletely();
		expect(h.flushRequests).toEqual([1, 2, 3]);
		h.gate.resolve(3);
		expect(h.showDialog).toHaveBeenCalledTimes(3);
		expect(h.state().agentQuitCleanupInProgress).toBe(true);

		h.resetQuitConfirmationWithRisks(["persistence-failed", "unsaved-files"]);
		h.finishPhase1();
		h.finishPhase2();
		expect(h.flushRequests).toEqual([1, 2, 3]);
		expect(h.showDialog).toHaveBeenCalledTimes(3);
		expect(h.state()).toMatchObject({ windowOpen: false, quitCompleted: true });
	});
});

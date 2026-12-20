// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
	CHAT_DRAFT_FLUSH_TIMEOUT_MS,
	chatDraftUnloadDialog,
	confirmUnsafeChatDraftLeave,
	createChatDraftFlushGate,
	shouldPreventUnsafeChatDraftClose,
} from "./chat-draft-unload";
import type { ChatDraftBoundaryKind } from "../shared/chat-draft-risk";

const copy = { title: "Brouillon", message: "Non enregistré", detail: "Copiez le brouillon avant de partir.", stay: "Rester", leave: "Quitter quand même" };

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
});

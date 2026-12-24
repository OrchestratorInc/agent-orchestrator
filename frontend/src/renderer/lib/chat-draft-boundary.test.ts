// @vitest-environment node
import { appI18n } from "../i18n/instance";
import { describe, expect, it, vi } from "vitest";

import {
	chatDraftBoundaryCopy,
	chatDraftDialogCopy,
	chatDraftDiscardWarning,
	confirmDiscardChatDraft,
	confirmDiscardChatDrafts,
	flushAndGetWindowChatDraftRisks,
	getChatDraftBoundary,
	getChatDraftBoundaries,
	getWindowChatDraftRisks,
	pendingChatDraftFlusherCountForTest,
	registerChatDraftFlusher,
	registerRetainedChatDraftFlusher,
	setChatDraftBoundary,
	settleWindowChatDraftRisks,
	setWindowChatDraftRisk,
	subscribeChatDraftBoundaries,
} from "./chat-draft-boundary";

describe("Chat draft destructive-boundary state", () => {
	it("isolates sessions and keeps another unsafe source when one clears", () => {
		setChatDraftBoundary("session-a", "composer", "pending-attachments");
		setChatDraftBoundary("session-a", "inline-edit", "persistence-failed");
		setChatDraftBoundary("session-b", "composer", "pending-attachments");

		expect(getChatDraftBoundary("session-a")).toBe("persistence-failed");
		setChatDraftBoundary("session-a", "inline-edit", undefined);
		expect(getChatDraftBoundary("session-a")).toBe("pending-attachments");
		expect(getChatDraftBoundary("session-b")).toBe("pending-attachments");

		setChatDraftBoundary("session-a", "composer", undefined);
		setChatDraftBoundary("session-b", "composer", undefined);
	});

	it("preserves every active risk kind for mixed boundary decisions", () => {
		setChatDraftBoundary("session-mixed", "inline-edit", "pending-attachments");
		setChatDraftBoundary("session-mixed", "composer", [
			"persistence-failed",
		]);

		expect(getChatDraftBoundaries("session-mixed")).toEqual([
			"persistence-failed",
			"pending-attachments",
		]);

		setChatDraftBoundary("session-mixed", "inline-edit", undefined);
		setChatDraftBoundary("session-mixed", "composer", undefined);
	});

	it("preserves simultaneous risks reported by the same composer", () => {
		setChatDraftBoundary("session-same-source", "composer", [
			"persistence-failed",
			"pending-attachments",
		]);

		expect(getChatDraftBoundary("session-same-source")).toBe("persistence-failed");
		expect(getChatDraftBoundaries("session-same-source")).toEqual([
			"persistence-failed",
			"pending-attachments",
		]);

		setChatDraftBoundary("session-same-source", "composer", undefined);
	});

	it("keeps one stable aggregate snapshot across equivalent updates", () => {
		setChatDraftBoundary("session-stable", "composer", [
			"pending-attachments",
			"persistence-failed",
		]);
		const first = getChatDraftBoundaries("session-stable");

		setChatDraftBoundary("session-stable", "composer", [
			"persistence-failed",
			"pending-attachments",
			"pending-attachments",
		]);
		expect(getChatDraftBoundaries("session-stable")).toBe(first);

		setChatDraftBoundary("session-stable", "composer", undefined);
	});

	it("notifies subscribers only when the effective source state changes", () => {
		const listener = vi.fn();
		const unsubscribe = subscribeChatDraftBoundaries(listener);
		setChatDraftBoundary("session-notify", "composer", "persistence-failed");
		setChatDraftBoundary("session-notify", "composer", "persistence-failed");
		setChatDraftBoundary("session-notify", "composer", undefined);
		unsubscribe();

		expect(listener).toHaveBeenCalledTimes(2);
	});

	it("asks for explicit discard using precise copy", () => {
		const confirm = vi.fn(() => false);
		expect(confirmDiscardChatDraft("pending-attachments", confirm)).toBe(false);
		expect(confirm).toHaveBeenCalledWith(expect.stringContaining(chatDraftBoundaryCopy("pending-attachments")));
		expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Leave this chat anyway?"));
	});

	it("describes every active risk before a mixed discard", () => {
		const confirm = vi.fn((_message: string) => true);
		expect(
			confirmDiscardChatDrafts(["persistence-failed", "pending-attachments"], confirm),
		).toBe(true);
		const warning = confirm.mock.calls[0]?.[0];
		expect(warning).toContain(chatDraftBoundaryCopy("persistence-failed"));
		expect(warning).toContain(chatDraftBoundaryCopy("pending-attachments"));
	});

	it("builds reusable app-rendered warning copy without duplicate risks", () => {
		expect(chatDraftDiscardWarning([])).toBeUndefined();
		expect(
			chatDraftDiscardWarning(["persistence-failed", "persistence-failed"]),
		).toBe(
			`${chatDraftBoundaryCopy("persistence-failed")}\n\nLeave this chat anyway?`,
		);
	});

	it("waits for an asynchronous draft save before it reports the window risks", async () => {
		let finish!: (saved: boolean) => void;
		const unregister = registerChatDraftFlusher(() => new Promise<boolean>((resolve) => { finish = resolve; }));
		try {
			const settled = vi.fn();
			const saving = settleWindowChatDraftRisks().then(settled);
			await Promise.resolve();
			expect(settled).not.toHaveBeenCalled();
			finish(true);
			await saving;
			expect(settled).toHaveBeenCalledWith([]);

			const failing = settleWindowChatDraftRisks();
			finish(false);
			expect(await failing).toEqual(["persistence-failed"]);
		} finally {
			unregister();
		}
	});

	it("also flushes an edit made while the first save runs", async () => {
		const later = vi.fn(async () => true);
		let unregisterLater = () => {};
		const unregister = registerChatDraftFlusher(async () => { unregisterLater = registerChatDraftFlusher(later); return true; });
		try {
			expect(await settleWindowChatDraftRisks()).toEqual([]);
			expect(later).toHaveBeenCalled();
		} finally {
			unregister();
			unregisterLater();
		}
	});

	it("keeps retained window risks in the close snapshot until a retained flusher clears them", () => {
		let canSave = false;
		const unregister = registerRetainedChatDraftFlusher(() => {
			if (canSave) setWindowChatDraftRisk("persistence-failed", false);
		});
		try {
			setWindowChatDraftRisk("persistence-failed", true);
			expect(pendingChatDraftFlusherCountForTest()).toBe(0);
			expect(getWindowChatDraftRisks()).toEqual(["persistence-failed"]);
			expect(flushAndGetWindowChatDraftRisks()).toEqual(["persistence-failed"]);

			canSave = true;
			expect(flushAndGetWindowChatDraftRisks()).toEqual([]);
			expect(getWindowChatDraftRisks()).toEqual([]);
		} finally {
			unregister();
			setWindowChatDraftRisk("persistence-failed", false);
		}
	});
});

it("uses the selected locale for renderer and native leave warnings", async () => {
	await appI18n.changeLanguage("fr");
	try {
		const copy = chatDraftDialogCopy(["persistence-failed", "pending-attachments"]);
		expect(copy).toMatchObject({ title: "Brouillon de conversation non enregistré", stay: "Rester", leave: "Quitter quand même" });
		expect(copy.detail).toContain("Les pièces jointes sont en cours d’enregistrement");
		expect(chatDraftDiscardWarning(["persistence-failed"])).toContain("Quitter quand même cette conversation ?");
	} finally {
		await appI18n.changeLanguage("en");
	}
});

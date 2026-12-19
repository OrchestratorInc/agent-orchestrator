// @vitest-environment node
import { captureFileReference } from "../../shared/chat-file-reference";
import { writeChatFileReferences } from "./chat-drafts";
import { describe, expect, it, vi } from "vitest";

import {
	acknowledgeChatComposerMutation,
	acknowledgeChatInlineEditMutation,
	activateChatDraftScope,
	beginChatComposerMutation,
	beginChatInlineEditMutation,
	cancelChatComposerMutation,
	cancelChatInlineEditMutation,
	clearAcceptedChatComposer,
	clearAcceptedChatInlineEdit,
	clearRejectedChatComposerDelivery,
	clearRejectedChatInlineEditDelivery,
	clearUncertainChatInlineEditDelivery,
	clearUncertainChatComposerDelivery,
	discardUnsentChatComposerDelivery,
	finishChatComposerMutation,
	finishChatInlineEditMutation,
	getChatComposerMutation,
	getChatInlineEditMutation,
	markChatComposerDeliveryAccepted,
	markChatInlineEditDeliveryAccepted,
	parkChatComposerDelivery,
	prepareChatComposerDelivery,
	chatDraftCanvasCommentIds,
	prepareChatInlineEditDelivery,
	readChatSessionDraft,
	restoreUnsentChatComposerDelivery,
	reviveUnsentChatComposerDelivery,
	subscribeChatDraftRuntime,
	writeChatAttachments,
	writeChatComposerText,
	writeChatComposerResetContext,
	writeChatExcerptReferences,
	writeChatInlineEdit,
	type DraftStorage,
	type ChatDraftScope,
} from "./chat-drafts";

class MemoryStorage implements DraftStorage {
	readonly values = new Map<string, string>();

	getItem(key: string) {
		return this.values.get(key) ?? null;
	}

	setItem(key: string, value: string) {
		this.values.set(key, value);
	}

	removeItem(key: string) {
		this.values.delete(key);
	}
}

it("persists and prepares a chart-only annotation without inventing selected text", () => {
	const storage = new MemoryStorage();
	const ref = { id: "chart", conversationId: "c", messageId: "m", revision: 1, role: "assistant" as const, text: "", snapshot: { version: 1, referenceFormat: "numbered-v1" as const, captureMode: "block" as const, containsFlowchart: true, badgeOnly: true, rawText: "```mermaid\nflowchart LR; A-->B\n```" } };
	const anchored = { ...ref, snapshot: { ...ref.snapshot, sourceRange: { start: 50, end: 50 + ref.snapshot.rawText.length, offsetUnit: "utf-16" as const }, diagramRange: { start: 50, end: 50 + ref.snapshot.rawText.length, offsetUnit: "utf-16" as const } } };
	writeChatExcerptReferences("anchored-chart-draft", [anchored], storage);
	expect(readChatSessionDraft("anchored-chart-draft", storage).composer.excerpts).toEqual([anchored]);
	expect(writeChatExcerptReferences("chart-draft", [ref], storage).ok).toBe(true);
	expect(readChatSessionDraft("chart-draft", storage).composer.excerpts).toEqual([ref]);
	const prepared = prepareChatComposerDelivery("chart-draft", { kind: "send", composerText: "", requestText: "", attachments: [], excerpts: [ref], clientMessageId: "chart-delivery" }, storage);
	expect(prepared.ok).toBe(true);
	expect(readChatSessionDraft("chart-draft", storage).composer.delivery?.excerpts).toEqual([ref]);
	const invalid = { ...ref, snapshot: { ...ref.snapshot, rawText: "" } };
	writeChatExcerptReferences("invalid-chart-draft", [invalid], storage);
	expect(readChatSessionDraft("invalid-chart-draft", storage).composer.excerpts ?? []).not.toContainEqual(invalid);
});

it("keeps an annotation added while an annotated send is in flight, without resending the sent text", () => {
	const storage = new MemoryStorage();
	const scope = "annotate-during-delivery";
	const sent = { id: "sent", conversationId: "c", messageId: "m", revision: 1, role: "assistant" as const, text: "first", comment: "shorter" };
	const added = { ...sent, id: "added", text: "second", comment: undefined };
	const edited = { ...sent, comment: "much shorter" };
	writeChatComposerText(scope, "question", storage);
	writeChatExcerptReferences(scope, [sent], storage);
	const prepared = prepareChatComposerDelivery(scope, { kind: "send", optimistic: true, composerText: "question", requestText: "question", attachments: [], excerpts: [sent], clientMessageId: "annotated" }, storage);
	expect(prepared.ok && prepared.mutation.draft).toBeUndefined();
	const delivery = prepared.ok ? prepared.mutation : undefined;
	expect(writeChatExcerptReferences(scope, [edited, added], storage).ok).toBe(true);
	expect(readChatSessionDraft(scope, storage).composer.revision).toBe(delivery?.revision);
	markChatComposerDeliveryAccepted(scope, "annotated", delivery!.revision, storage);
	expect(clearAcceptedChatComposer(scope, delivery!.revision, storage).cleared).toBe(true);
	const composer = readChatSessionDraft(scope, storage).composer;
	expect(composer.text).toBe("");
	expect(composer.excerpts).toEqual([edited, added]);
	expect(readChatSessionDraft(scope, storage).composer.delivery).toBeUndefined();
});

it("refuses file reference writes during reserved preparation and accepts them after release", () => {
	const storage = new MemoryStorage();
	const scope = "reserved-file-intake";
	writeChatComposerText(scope, "question", storage);
	const snapshot = readChatSessionDraft(scope, storage).composer;
	const token = beginChatComposerMutation(scope)!;
	const ref = captureFileReference({ path: "a.ts", side: "file", line: 1, endLine: 1, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "captured();" }] }, scope);
	expect(writeChatFileReferences(scope, [ref], storage).ok).toBe(false);
	expect(readChatSessionDraft(scope, storage).composer).toEqual(snapshot);
	cancelChatComposerMutation(scope, token);
	expect(writeChatFileReferences(scope, [ref], storage).ok).toBe(true);
	expect(readChatSessionDraft(scope, storage).composer.fileReferences).toEqual([ref]);
});

describe("optimistic composer drafts", () => {
	const sent = { id: "sent", path: ".ao/attachments/sent.png", name: "sent.png", mimeType: "image/png", bytes: 4 };
	const next = { ...sent, id: "next", path: ".ao/attachments/next.png" };
	const input = {
		kind: "send" as const, optimistic: true, nativeImages: true,
		composerText: "same request", attachments: [sent],
		requestText: "same request\n\nAttached files:\n- .ao/attachments/sent.png",
		clientMessageId: "optimistic-send-1",
	};

	it("separates the sent snapshot from a repeated next draft and keeps both across retry", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatComposerDelivery("optimistic", input, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		expect(prepared.draft.composer).toMatchObject({
			revision: prepared.mutation.revision + 1, text: "", attachments: [],
			delivery: { nativeImages: true, draft: { text: input.composerText, attachments: [sent] } },
		});
		writeChatComposerText("optimistic", input.composerText, storage);
		writeChatAttachments("optimistic", [next], storage);
		const retry = prepareChatComposerDelivery("optimistic", { ...input, clientMessageId: "ignored" }, storage);
		expect(retry).toMatchObject({ ok: true, recovered: true, mutation: prepared.mutation });
		markChatComposerDeliveryAccepted("optimistic", input.clientMessageId, prepared.mutation.revision, storage);
		expect(clearAcceptedChatComposer("optimistic", prepared.mutation.revision, storage, [sent.id, next.id]))
			.toMatchObject({ ok: true, cleared: false });
		expect(readChatSessionDraft("optimistic", storage).composer).toMatchObject({ text: input.composerText, attachments: [next] });
		expect(readChatSessionDraft("optimistic", storage).composer.delivery).toBeUndefined();
	});

	it("records acceptance of a message carrying cloud attachment references", () => {
		const storage = new MemoryStorage();
		const cloudFile = { id: "cloud", path: "ao-cloud-attachment:4dc20886-1485-45f9-b18d-9135f090bffb/moose.png", name: "moose.png", mimeType: "image/png", bytes: 4 };
		const cloudInput = {
			...input, nativeImages: false, attachments: [cloudFile],
			requestText: `same request\n\nAttached files (read these files in the workspace):\n- ${cloudFile.path}`,
			clientMessageId: "cloud-send-1",
		};
		const prepared = prepareChatComposerDelivery("cloud", cloudInput, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		expect(markChatComposerDeliveryAccepted("cloud", cloudInput.clientMessageId, prepared.mutation.revision, storage).ok).toBe(true);
		expect(clearAcceptedChatComposer("cloud", prepared.mutation.revision, storage, [cloudFile.id]))
			.toMatchObject({ ok: true, cleared: true });
		expect(readChatSessionDraft("cloud", storage).composer).toMatchObject({ text: "", attachments: [] });
	});

	it("reports the untouched empty next composer as cleared after acceptance", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatComposerDelivery("empty-next-draft", input, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		expect(clearAcceptedChatComposer("empty-next-draft", prepared.mutation.revision, storage))
			.toMatchObject({ ok: true, cleared: true, draft: { composer: { text: "", attachments: [] } } });
		expect(readChatSessionDraft("empty-next-draft", storage).composer.delivery).toBeUndefined();
	});

	it.each(["empty", "text", "attachment", "reset"])("keeps the rejected original alongside a %s next draft", (kind) => {
		const storage = new MemoryStorage();
		const prepared = prepareChatComposerDelivery("rejected", input, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		if (kind === "text") writeChatComposerText("rejected", "next draft", storage);
		if (kind === "attachment") writeChatAttachments("rejected", [next], storage);
		if (kind === "reset") writeChatComposerResetContext("rejected", true, storage);
		expect(clearRejectedChatComposerDelivery("rejected", input.clientMessageId, prepared.mutation.revision, storage).ok).toBe(true);
		const restored = readChatSessionDraft("rejected", storage).composer;
		if (kind === "empty") {
			expect(restored).toMatchObject({ text: input.composerText, attachments: [sent] });
			expect(restored.delivery).toBeUndefined();
		} else {
			expect(restored.text).toBe(kind === "text" ? "next draft" : "");
			expect(restored.attachments).toEqual(kind === "attachment" ? [next] : []);
			expect(restored.delivery).toEqual(prepared.mutation);
			if (kind === "reset") expect(restored.resetContext).toBe(true);
		}
	});

	it("keeps the editable draft intact when optimistic preparation cannot persist", () => {
		const backing = new MemoryStorage();
		writeChatComposerText("unproven-optimistic", input.composerText, backing);
		const failing: DraftStorage = {
			getItem: backing.getItem.bind(backing), removeItem: backing.removeItem.bind(backing),
			setItem: () => { throw new DOMException("full", "QuotaExceededError"); },
		};
		expect(prepareChatComposerDelivery("unproven-optimistic", input, failing).ok).toBe(false);
		expect(readChatSessionDraft("unproven-optimistic", backing).composer.text).toBe(input.composerText);
		expect(readChatSessionDraft("unproven-optimistic", backing).composer.delivery).toBeUndefined();
	});

	it("skips a stale failed-save retry without changing a newer draft", () => {
		const storage = new MemoryStorage();
		const old = writeChatComposerText("failed-save", "draft A", storage);
		const newer = writeChatComposerText("failed-save", "draft B", storage);
		expect(writeChatComposerText("failed-save", "unsaved A", storage, old.draft.composer.revision)).toEqual(newer);
		expect(readChatSessionDraft("failed-save", storage).composer.text).toBe("draft B");
		expect(writeChatComposerText("failed-save", "latest draft", storage, newer.draft.composer.revision).draft.composer.text).toBe("latest draft");
	});

	it.each([
		null,
		{ text: 1, attachments: [] },
		{ text: "original", attachments: null },
		{ text: "original", attachments: [{ ...sent, id: "" }] },
		{ text: "original", attachments: [{ ...sent, path: "/outside-workspace" }] },
	])("rejects an invalid persisted sent snapshot: %j", (draft) => {
		const storage = new MemoryStorage();
		prepareChatComposerDelivery("invalid-snapshot", input, storage);
		for (const [key, raw] of storage.values) {
			const record = JSON.parse(raw);
			if (record.composer) {
				record.composer.delivery.draft = draft;
				storage.setItem(key, JSON.stringify(record));
			}
		}
		expect(readChatSessionDraft("invalid-snapshot", storage).composer.delivery).toBeUndefined();
	});

	it("keeps excerpt sends recoverable for editing after a definitive refusal", () => {
		const storage = new MemoryStorage();
		const excerpts = [{
			id: "excerpt-1", conversationId: "conversation-1", messageId: "message-1",
			revision: 2, text: "selected context", role: "assistant" as const,
		}];
		const prepared = prepareChatComposerDelivery("excerpt-refusal", { ...input, excerpts }, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		expect(prepared.draft.composer).toMatchObject({
			revision: prepared.mutation.revision, text: input.composerText,
			attachments: [sent], excerpts,
		});
		expect(prepared.mutation.draft).toBeUndefined();
		expect(prepared.mutation.excerpts).toEqual(excerpts);

		expect(clearRejectedChatComposerDelivery("excerpt-refusal", input.clientMessageId, prepared.mutation.revision, storage).ok).toBe(true);
		const restored = readChatSessionDraft("excerpt-refusal", storage).composer;
		expect(restored).toMatchObject({ text: input.composerText, attachments: [sent], excerpts });
		expect(restored.delivery).toBeUndefined();
	});
});

describe("Chat draft storage", () => {
	it("persists transcript excerpts and journals the exact references for retry", () => {
		const storage = new MemoryStorage();
		const scope: ChatDraftScope = { sessionId: "excerpt-session", incarnation: "excerpt-session" };
		const excerpts = [{
			id: "excerpt-1",
			conversationId: "conversation-1",
			messageId: "message-1",
			revision: 2,
			text: "selected context",
			role: "assistant" as const,
		}];

		expect(writeChatExcerptReferences(scope, excerpts, storage).ok).toBe(true);
		expect(readChatSessionDraft(scope, storage).composer.excerpts).toEqual(excerpts);
		const prepared = prepareChatComposerDelivery(scope, {
			kind: "send",
			composerText: "follow up",
			attachments: [],
			excerpts,
			requestText: "follow up",
			clientMessageId: "delivery-1",
		}, storage);
		expect(prepared.ok).toBe(true);
		if (!prepared.ok) return;
		expect(prepared.mutation.excerpts).toEqual(excerpts);
		expect(clearAcceptedChatComposer(scope, prepared.mutation.revision, storage)).toMatchObject({
			ok: true,
			cleared: true,
		});
		expect(readChatSessionDraft(scope, storage).composer.excerpts ?? []).toEqual([]);
	});

	it("lets authoritative recreation purge once while every late obsolete callback fails closed", () => {
		const storage = new MemoryStorage();
		const first: ChatDraftScope = {
			sessionId: "session-recreated",
			incarnation: "2026-08-25T09:00:00.000Z",
		};
		const replacement: ChatDraftScope = {
			sessionId: first.sessionId,
			incarnation: "2026-08-26T09:00:00.000Z",
		};
		expect(activateChatDraftScope(first, storage)).toMatchObject({ ok: true });
		writeChatComposerText(first, "belongs to deleted session", storage);
		writeChatAttachments(
			first,
			[
				{
					id: "old-attachment",
					path: ".ao/attachments/old.png",
					name: "old.png",
					mimeType: "image/png",
					bytes: 10,
				},
			],
			storage,
		);
		const oldSend = prepareChatComposerDelivery(
			first,
			{
				kind: "steer",
				composerText: "belongs to deleted session",
				attachments: [],
				requestText: "belongs to deleted session",
				clientMessageId: "old-unresolved-delivery",
			},
			storage,
		);
		const oldEdit = prepareChatInlineEditDelivery(
			first,
			{
				turnId: "old-turn",
				text: "old edit",
				content: [],
				clientMessageId: "old-edit-delivery",
			},
			storage,
		);
		expect(oldSend.ok).toBe(true);
		expect(oldEdit.ok).toBe(true);
		expect(beginChatComposerMutation(first)).toBeTypeOf("symbol");
		expect(beginChatInlineEditMutation(first)).toBeTypeOf("symbol");

		expect(activateChatDraftScope(replacement, storage)).toMatchObject({
			ok: true,
			replaced: true,
		});
		expect(writeChatComposerText(replacement, "replacement draft", storage).ok).toBe(true);
		expect(
			writeChatAttachments(
				replacement,
				[
					{
						id: "new-attachment",
						path: ".ao/attachments/new.png",
						name: "new.png",
						mimeType: "image/png",
						bytes: 20,
					},
				],
				storage,
			).ok,
		).toBe(true);
		expect(
			writeChatInlineEdit(
				replacement,
				{ turnId: "new-turn", text: "replacement edit", content: [] },
				storage,
			).ok,
		).toBe(true);

		// These model late FileReader/staging, send, edit, and stale-render callbacks
		// from the deleted incarnation after the replacement already owns storage.
		expect(writeChatComposerText(first, "late old text", storage).ok).toBe(false);
		expect(
			writeChatAttachments(
				first,
				[
					{
						id: "late-old-attachment",
						path: ".ao/attachments/late-old.png",
						name: "late-old.png",
						mimeType: "image/png",
						bytes: 30,
					},
				],
				storage,
			).ok,
		).toBe(false);
		expect(
			markChatComposerDeliveryAccepted(
				first,
				"old-unresolved-delivery",
				oldSend.mutation!.revision,
				storage,
			).ok,
		).toBe(false);
		expect(
			markChatInlineEditDeliveryAccepted(
				first,
				"old-edit-delivery",
				oldEdit.mutation!.revision,
				storage,
			).ok,
		).toBe(false);
		expect(activateChatDraftScope(first, storage)).toMatchObject({
			ok: false,
			reason: "obsolete",
		});

		const restored = readChatSessionDraft(replacement, storage);
		expect(restored).toMatchObject({
			sessionId: replacement.sessionId,
			incarnation: replacement.incarnation,
			composer: {
				text: "replacement draft",
				attachments: [{ id: "new-attachment", path: ".ao/attachments/new.png" }],
			},
			inlineEdit: { turnId: "new-turn", text: "replacement edit" },
		});
		expect(restored.composer.delivery).toBeUndefined();
		expect(getChatComposerMutation(first)).toEqual({ pending: false });
		expect(getChatInlineEditMutation(first)).toEqual({ pending: false });
	});

	it("keeps both incarnations fail closed until an interrupted authoritative purge finishes", () => {
		const backing = new MemoryStorage();
		const first: ChatDraftScope = {
			sessionId: "session-purge",
			incarnation: "2026-08-25T09:00:00.000Z",
		};
		const replacement: ChatDraftScope = {
			sessionId: first.sessionId,
			incarnation: "2026-08-26T09:00:00.000Z",
		};
		expect(activateChatDraftScope(first, backing)).toMatchObject({ ok: true });
		writeChatComposerText(first, "obsolete", backing);
		const blockedRemoval: DraftStorage = {
			getItem: backing.getItem.bind(backing),
			setItem: backing.setItem.bind(backing),
			removeItem: () => {
				throw new DOMException("blocked", "SecurityError");
			},
		};

		expect(activateChatDraftScope(replacement, blockedRemoval)).toMatchObject({
			ok: false,
			reason: "storage",
		});
		expect(writeChatComposerText(first, "late obsolete write", backing).ok).toBe(false);
		expect(writeChatComposerText(replacement, "too early", backing).ok).toBe(false);
		expect(backing.values.get(`ao.chat.draft:${encodeURIComponent(first.sessionId)}`)).toContain(
			"obsolete",
		);

		expect(activateChatDraftScope(replacement, backing)).toMatchObject({
			ok: true,
			replaced: true,
		});
		expect(writeChatComposerText(replacement, "replacement draft", backing).ok).toBe(true);
		expect(readChatSessionDraft(replacement, backing).composer.text).toBe("replacement draft");
		expect(writeChatComposerText(first, "still obsolete", backing).ok).toBe(false);
	});

	it("purges retained receipts when an authoritative incarnation replaces their scope", () => {
		const storage = new MemoryStorage();
		const first: ChatDraftScope = {
			sessionId: "session-retained-receipts",
			incarnation: "2026-08-25T09:00:00.000Z",
		};
		const replacement: ChatDraftScope = {
			sessionId: first.sessionId,
			incarnation: "2026-08-26T09:00:00.000Z",
		};
		expect(activateChatDraftScope(first, storage)).toMatchObject({ ok: true });

		const composerRevision = writeChatComposerText(first, "accepted", storage).draft.composer
			.revision;
		const composerToken = beginChatComposerMutation(first)!;
		finishChatComposerMutation(
			first,
			composerToken,
			composerRevision,
			clearAcceptedChatComposer(first, composerRevision, storage),
		);
		const inlineRevision = writeChatInlineEdit(
			first,
			{ turnId: "turn-1", text: "accepted edit", content: [] },
			storage,
		).draft.inlineEdit!.revision;
		const inlineToken = beginChatInlineEditMutation(first)!;
		finishChatInlineEditMutation(
			first,
			inlineToken,
			inlineRevision,
			clearAcceptedChatInlineEdit(first, inlineRevision, storage),
		);
		expect(getChatComposerMutation(first).accepted).toBeDefined();
		expect(getChatInlineEditMutation(first).accepted).toBeDefined();

		expect(activateChatDraftScope(replacement, storage)).toMatchObject({
			ok: true,
			replaced: true,
			previousIncarnation: first.incarnation,
		});
		expect(getChatComposerMutation(first)).toEqual({ pending: false });
		expect(getChatInlineEditMutation(first)).toEqual({ pending: false });
	});

	it("warned abandon clears only an uncertain steer journal", () => {
		const storage = new MemoryStorage();
		const scope: ChatDraftScope = { sessionId: "session-abandon", incarnation: "one" };
		const attachment = {
			id: "staged",
			path: ".ao/attachments/staged.png",
			name: "staged.png",
			mimeType: "image/png",
			bytes: 10,
		};
		const prepared = prepareChatComposerDelivery(
			scope,
			{
				kind: "steer",
				composerText: "possibly delivered",
				attachments: [attachment],
				requestText: "possibly delivered",
				clientMessageId: "uncertain-steer",
			},
			storage,
		);
		expect(prepared.ok).toBe(true);

		expect(
			clearUncertainChatComposerDelivery(
				scope,
				"uncertain-steer",
				prepared.mutation!.revision,
				storage,
			),
		).toMatchObject({ ok: true });
		expect(readChatSessionDraft(scope, storage).composer).toMatchObject({
			text: "possibly delivered",
			attachments: [attachment],
		});
		expect(readChatSessionDraft(scope, storage).composer.delivery).toBeUndefined();
	});
	it("round-trips independent composer, attachment, and inline-edit state per session", () => {
		const storage = new MemoryStorage();
		writeChatComposerText("session/a", "composer A", storage);
		writeChatAttachments(
			"session/a",
			[
				{
					id: "attachment-a",
					path: ".ao/attachments/attachment-a.png",
					name: "a.png",
					mimeType: "image/png",
					bytes: 4,
				},
			],
			storage,
		);
		writeChatInlineEdit(
			"session/a",
			{
				turnId: "turn-a",
				text: "edit A",
				content: [{ type: "image", name: "a.png" }],
			},
			storage,
		);
		writeChatComposerText("session/b", "composer B", storage);

		const sessionA = readChatSessionDraft("session/a", storage);
		expect(sessionA.composer.text).toBe("composer A");
		expect(sessionA.composer.attachments).toEqual([
			expect.objectContaining({
				id: "attachment-a",
				path: ".ao/attachments/attachment-a.png",
			}),
		]);
		expect(sessionA.inlineEdit).toEqual(expect.objectContaining({ turnId: "turn-a", text: "edit A" }));
		expect(readChatSessionDraft("session/b", storage).composer.text).toBe("composer B");
	});

	it("does not clear a composer revision changed while an accepted send was pending", () => {
		const storage = new MemoryStorage();
		const accepted = writeChatComposerText("session-a", "submitted", storage).draft.composer.revision;
		writeChatComposerText("session-a", "newer input", storage);

		const staleClear = clearAcceptedChatComposer("session-a", accepted, storage);
		expect(staleClear).toMatchObject({ ok: true, cleared: false });
		expect(readChatSessionDraft("session-a", storage).composer.text).toBe("newer input");

		const whitespaceRevision = writeChatComposerText("session-a", "submitted ", storage).draft.composer.revision;
		expect(clearAcceptedChatComposer("session-a", accepted, storage)).toMatchObject({
			ok: true,
			cleared: false,
		});
		expect(readChatSessionDraft("session-a", storage).composer.text).toBe("submitted ");

		expect(clearAcceptedChatComposer("session-a", whitespaceRevision, storage)).toMatchObject({
			ok: true,
			cleared: true,
		});
		expect(readChatSessionDraft("session-a", storage).composer.text).toBe("");
	});

	it("clears inline-edit metadata without touching the independent composer", () => {
		const storage = new MemoryStorage();
		writeChatComposerText("session-a", "keep composer", storage);
		writeChatInlineEdit("session-a", { turnId: "turn-a", text: "discard edit", content: [] }, storage);

		expect(writeChatInlineEdit("session-a", undefined, storage).ok).toBe(true);
		const restored = readChatSessionDraft("session-a", storage);
		expect(restored.inlineEdit).toBeUndefined();
		expect(restored.composer.text).toBe("keep composer");
	});

	it("does not clear a newer inline edit when an older accepted edit completes", () => {
		const storage = new MemoryStorage();
		const accepted = writeChatInlineEdit(
			"session-a",
			{ turnId: "turn-a", text: "submitted edit", content: [] },
			storage,
		).draft.inlineEdit?.revision;
		expect(accepted).toBeTypeOf("string");
		writeChatInlineEdit("session-a", { turnId: "turn-a", text: "newer remounted edit", content: [] }, storage);

		expect(clearAcceptedChatInlineEdit("session-a", accepted!, storage)).toMatchObject({
			ok: true,
			cleared: false,
		});
		expect(readChatSessionDraft("session-a", storage).inlineEdit?.text).toBe("newer remounted edit");
	});

	it("rejects corrupt and foreign-session records", () => {
		const storage = new MemoryStorage();
		const key = `ao.chat.draft:${encodeURIComponent("session-a")}`;
		storage.setItem(key, "not json");
		expect(readChatSessionDraft("session-a", storage).composer.text).toBe("");
		expect(writeChatComposerText("session-a", "recovered", storage).ok).toBe(true);
		expect(readChatSessionDraft("session-a", storage).composer.text).toBe("recovered");

		storage.setItem(
			key,
			JSON.stringify({
				schemaVersion: 1,
				sessionId: "session-b",
				composer: { revision: 1, text: "leak", attachments: [] },
			}),
		);
		expect(readChatSessionDraft("session-a", storage).composer.text).toBe("");
	});

	it("reports quota and removal failures instead of silently claiming durability", () => {
		const unreadableStorage: DraftStorage = {
			getItem: () => {
				throw new DOMException("blocked", "SecurityError");
			},
			setItem: () => undefined,
			removeItem: () => undefined,
		};
		expect(writeChatAttachments("session-a", [], unreadableStorage).ok).toBe(false);
		expect(clearAcceptedChatComposer("session-a", 0, unreadableStorage)).toMatchObject({
			ok: false,
			cleared: false,
		});

		const quotaStorage: DraftStorage = {
			getItem: () => null,
			setItem: () => {
				throw new DOMException("full", "QuotaExceededError");
			},
			removeItem: () => undefined,
		};
		expect(writeChatComposerText("session-a", "not durable", quotaStorage).ok).toBe(false);

		const backing = new MemoryStorage();
		const accepted = writeChatComposerText("session-a", "accepted", backing).draft.composer.revision;
		const removalFailure: DraftStorage = {
			getItem: (key) => backing.getItem(key),
			setItem: (key, value) => backing.setItem(key, value),
			removeItem: () => {
				throw new DOMException("blocked", "SecurityError");
			},
		};
		expect(clearAcceptedChatComposer("session-a", accepted, removalFailure)).toMatchObject({
			ok: false,
			cleared: false,
		});
		expect(readChatSessionDraft("session-a", backing).composer.text).toBe("accepted");
	});

	it("proves the exact composer and attachment draft before creating a durable delivery", () => {
		const storage = new MemoryStorage();
		const attachments = [
			{
				id: "attachment-a",
				path: ".ao/attachments/attachment-a.png",
				name: "a.png",
				mimeType: "image/png",
				bytes: 4,
			},
		];
		const prepared = prepareChatComposerDelivery(
			"session-proof",
			{
				kind: "send",
				composerText: "  durable prompt  ",
				attachments,
				requestText: "durable prompt\n\nAttached files:\n- .ao/attachments/attachment-a.png",
				clientMessageId: "delivery-proof-1",
			},
			storage,
		);

		expect(prepared).toMatchObject({
			ok: true,
			mutation: {
				kind: "send",
				state: "dispatching",
				clientMessageId: "delivery-proof-1",
				requestText: "durable prompt\n\nAttached files:\n- .ao/attachments/attachment-a.png",
			},
		});
		const restored = readChatSessionDraft("session-proof", storage);
		expect(restored.composer.text).toBe("  durable prompt  ");
		expect(restored.composer.attachments).toEqual(attachments);
		expect(restored.composer.delivery?.revision).toBe(restored.composer.revision);

		const retry = prepareChatComposerDelivery(
			"session-proof",
			{
				kind: "send",
				composerText: "ignored after reload",
				attachments: [],
				requestText: "ignored after reload",
				clientMessageId: "must-not-replace-the-durable-id",
			},
			storage,
		);
		expect(retry).toMatchObject({
			ok: true,
			recovered: true,
			mutation: { clientMessageId: "delivery-proof-1" },
		});
	});

	it("re-proves a restored delivery immediately before allowing a retry", () => {
		const backing = new MemoryStorage();
		prepareChatComposerDelivery(
			"session-restored-proof",
			{
				kind: "send",
				composerText: "restore me",
				attachments: [],
				requestText: "restore me",
				clientMessageId: "restored-proof-1",
			},
			backing,
		);
		const writeFailure: DraftStorage = {
			getItem: (key) => backing.getItem(key),
			setItem: () => {
				throw new DOMException("full", "QuotaExceededError");
			},
			removeItem: (key) => backing.removeItem(key),
		};

		expect(
			prepareChatComposerDelivery(
				"session-restored-proof",
				{
					kind: "send",
					composerText: "restore me",
					attachments: [],
					requestText: "restore me",
					clientMessageId: "must-still-reuse-restored-proof-1",
				},
				writeFailure,
			),
		).toMatchObject({ ok: false, recovered: true });
	});

	it("refuses dispatch when storage cannot prove the exact composer write", () => {
		const silentlyDroppingStorage: DraftStorage = {
			getItem: () => null,
			setItem: () => undefined,
			removeItem: () => undefined,
		};

		expect(
			prepareChatComposerDelivery(
				"session-unproven",
				{
					kind: "steer",
					composerText: "do not dispatch",
					attachments: [],
					requestText: "do not dispatch",
					clientMessageId: "unproven-1",
				},
				silentlyDroppingStorage,
			),
		).toMatchObject({ ok: false });
	});

	it.each([false, true])("keeps an accepted delivery durable when clearing local storage fails (optimistic: %s)", (optimistic) => {
		const backing = new MemoryStorage();
		const prepared = prepareChatComposerDelivery(
			"session-accepted",
			{
				kind: "send",
				optimistic,
				composerText: "accepted once",
				attachments: [],
				requestText: "accepted once",
				clientMessageId: "accepted-1",
			},
			backing,
		);
		expect(prepared.ok).toBe(true);
		expect(
			markChatComposerDeliveryAccepted(
				"session-accepted",
				"accepted-1",
				prepared.mutation!.revision,
				backing,
			).ok,
		).toBe(true);
		const removalFailure: DraftStorage = {
			getItem: (key) => backing.getItem(key),
			setItem: (key, value) => backing.setItem(key, value),
			removeItem: () => {
				throw new DOMException("blocked", "SecurityError");
			},
		};

		expect(
			clearAcceptedChatComposer(
				"session-accepted",
				prepared.mutation!.revision,
				removalFailure,
			),
		).toMatchObject({ ok: false, cleared: false });
		expect(readChatSessionDraft("session-accepted", backing).composer.delivery).toMatchObject({
			state: "accepted",
			clientMessageId: "accepted-1",
		});
	});

	it("removes sent attachments while preserving the next draft and its new attachments", () => {
		const storage = new MemoryStorage();
		const sent = { id: "sent", path: ".ao/attachments/sent.png", name: "sent.png", mimeType: "image/png", bytes: 4 };
		const next = { ...sent, id: "next", path: ".ao/attachments/next.png" };
		const prepared = prepareChatComposerDelivery("session-next-attachments", {
			kind: "send", composerText: "submitted", attachments: [sent],
			requestText: "submitted", clientMessageId: "sent-1",
		}, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		writeChatComposerText("session-next-attachments", "next draft", storage);
		writeChatAttachments("session-next-attachments", [sent, next], storage);
		expect(clearAcceptedChatComposer("session-next-attachments", prepared.mutation.revision, storage, [sent.id]))
			.toMatchObject({ ok: true, cleared: false });
		expect(readChatSessionDraft("session-next-attachments", storage).composer).toMatchObject({
			text: "next draft", attachments: [next],
		});
		expect(readChatSessionDraft("session-next-attachments", storage).composer.delivery).toBeUndefined();
	});

	describe("markChatComposerDeliveryAccepted failure reasons", () => {
		function prepareDelivery(scope: string | ChatDraftScope, storage: DraftStorage) {
			const prepared = prepareChatComposerDelivery(
				scope,
				{
					kind: "send",
					composerText: "accepted by the daemon",
					attachments: [],
					requestText: "accepted by the daemon",
					clientMessageId: "acceptance-1",
				},
				storage,
			);
			if (!prepared.ok) throw new Error("Failed to prepare test delivery");
			return prepared.mutation;
		}

		it("reports superseded after the session incarnation was replaced", () => {
			const storage = new MemoryStorage();
			const scope = { sessionId: "session-reset", incarnation: "2026-09-07T10:00:00Z" };
			expect(activateChatDraftScope(scope, storage).ok).toBe(true);
			const delivery = prepareDelivery(scope, storage);
			expect(activateChatDraftScope({ ...scope, incarnation: "2026-09-08T10:00:00Z" }, storage)).toMatchObject({
				ok: true,
				replaced: true,
			});

			expect(markChatComposerDeliveryAccepted(scope, "acceptance-1", delivery.revision, storage)).toMatchObject({
				ok: false,
				reason: "superseded",
			});
		});

		it("reports superseded when another surface already cleared the delivery", () => {
			const storage = new MemoryStorage();
			const delivery = prepareDelivery("session-cleared", storage);
			expect(markChatComposerDeliveryAccepted("session-cleared", "acceptance-1", delivery.revision, storage).ok).toBe(true);
			expect(clearAcceptedChatComposer("session-cleared", delivery.revision, storage).ok).toBe(true);

			expect(markChatComposerDeliveryAccepted("session-cleared", "acceptance-1", delivery.revision, storage)).toMatchObject({
				ok: false,
				reason: "superseded",
			});
		});

		it("reports superseded when the expected delivery identity no longer matches", () => {
			const storage = new MemoryStorage();
			const delivery = prepareDelivery("session-other-delivery", storage);

			expect(markChatComposerDeliveryAccepted("session-other-delivery", "another-id", delivery.revision, storage)).toMatchObject({
				ok: false,
				reason: "superseded",
			});
			expect(markChatComposerDeliveryAccepted("session-other-delivery", "acceptance-1", delivery.revision + 1, storage)).toMatchObject({
				ok: false,
				reason: "superseded",
			});
		});

		it("reports superseded when the local record was corrupted", () => {
			const backing = new MemoryStorage();
			const delivery = prepareDelivery("session-corrupt", backing);
			const corrupted: DraftStorage = {
				getItem: (key) => (key.startsWith("ao.chat.draft.active:") ? backing.getItem(key) : "{not json"),
				setItem: (key, value) => backing.setItem(key, value),
				removeItem: (key) => backing.removeItem(key),
			};

			expect(markChatComposerDeliveryAccepted("session-corrupt", "acceptance-1", delivery.revision, corrupted)).toMatchObject({
				ok: false,
				reason: "superseded",
			});
		});

		it("reports storage when the accepted state cannot be written", () => {
			const backing = new MemoryStorage();
			const delivery = prepareDelivery("session-write-fails", backing);
			const writeFailure: DraftStorage = {
				getItem: (key) => backing.getItem(key),
				setItem: () => {
					throw new DOMException("full", "QuotaExceededError");
				},
				removeItem: (key) => backing.removeItem(key),
			};

			expect(markChatComposerDeliveryAccepted("session-write-fails", "acceptance-1", delivery.revision, writeFailure)).toMatchObject({
				ok: false,
				reason: "storage",
			});
			expect(readChatSessionDraft("session-write-fails", backing).composer.delivery?.state).toBe("dispatching");
		});

		it("reports storage when the store cannot be read", () => {
			const backing = new MemoryStorage();
			const delivery = prepareDelivery("session-read-fails", backing);
			const unreadable: DraftStorage = {
				getItem: () => {
					throw new DOMException("blocked", "SecurityError");
				},
				setItem: (key, value) => backing.setItem(key, value),
				removeItem: (key) => backing.removeItem(key),
			};

			expect(markChatComposerDeliveryAccepted("session-read-fails", "acceptance-1", delivery.revision, unreadable)).toMatchObject({
				ok: false,
				reason: "storage",
			});
		});

		it("reports storage while this incarnation's own activation is unfinished", () => {
			const backing = new MemoryStorage();
			const scope = { sessionId: "session-activating", incarnation: "2026-09-07T10:00:00Z" };
			const replacement = { ...scope, incarnation: "2026-09-08T10:00:00Z" };
			expect(activateChatDraftScope(scope, backing).ok).toBe(true);
			const delivery = prepareDelivery(scope, backing);
			const removalFailure: DraftStorage = {
				getItem: (key) => backing.getItem(key),
				setItem: (key, value) => backing.setItem(key, value),
				removeItem: () => {
					throw new DOMException("blocked", "SecurityError");
				},
			};
			expect(activateChatDraftScope(replacement, removalFailure).ok).toBe(false);

			expect(markChatComposerDeliveryAccepted(replacement, "acceptance-1", delivery.revision, backing)).toMatchObject({
				ok: false,
				reason: "storage",
			});
			expect(markChatComposerDeliveryAccepted(scope, "acceptance-1", delivery.revision, backing)).toMatchObject({
				ok: false,
				reason: "superseded",
			});
		});
	});

	it("clears only the accepted delivery journal when a later composer revision exists", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatComposerDelivery(
			"session-later-composer",
			{
				kind: "send",
				composerText: "submitted",
				attachments: [],
				requestText: "submitted",
				clientMessageId: "submitted-1",
			},
			storage,
		);
		expect(prepared.ok).toBe(true);
		writeChatComposerText("session-later-composer", "newer draft", storage);

		expect(
			clearAcceptedChatComposer(
				"session-later-composer",
				prepared.mutation!.revision,
				storage,
			),
		).toMatchObject({ ok: true, cleared: false });
		const restored = readChatSessionDraft("session-later-composer", storage);
		expect(restored.composer.text).toBe("newer draft");
		expect(restored.composer.delivery).toBeUndefined();
	});

	it("clears only a refused steer journal while preserving a later composer revision", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatComposerDelivery(
			"session-refused-later-composer",
			{
				kind: "steer",
				optimistic: true,
				composerText: "submitted steer",
				attachments: [],
				requestText: "submitted steer",
				clientMessageId: "refused-steer-1",
			},
			storage,
		);
		expect(prepared.ok).toBe(true);
		expect(prepared.draft.composer).toMatchObject({ text: "submitted steer", attachments: [] });
		expect(prepared.draft.composer.delivery?.draft).toBeUndefined();
		writeChatComposerText("session-refused-later-composer", "newer unsent draft", storage);

		expect(
			clearRejectedChatComposerDelivery(
				"session-refused-later-composer",
				"refused-steer-1",
				prepared.mutation!.revision,
				storage,
			),
		).toMatchObject({ ok: true });
		const restored = readChatSessionDraft("session-refused-later-composer", storage);
		expect(restored.composer.text).toBe("newer unsent draft");
		expect(restored.composer.delivery).toBeUndefined();
	});

	it("persists and accepts an inline-edit delivery with one stable client id", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatInlineEditDelivery(
			"session-edit-proof",
			{
				turnId: "turn-1",
				text: "durable edit",
				content: [],
				clientMessageId: "edit-proof-1",
			},
			storage,
		);

		expect(prepared).toMatchObject({
			ok: true,
			mutation: {
				state: "dispatching",
				turnId: "turn-1",
				requestText: "durable edit",
				clientMessageId: "edit-proof-1",
			},
		});
		expect(
			markChatInlineEditDeliveryAccepted(
				"session-edit-proof",
				"edit-proof-1",
				prepared.mutation!.revision,
				storage,
			),
		).toMatchObject({ ok: true });
		expect(readChatSessionDraft("session-edit-proof", storage).inlineEditDelivery?.state).toBe(
			"accepted",
		);
	});

	it("clears only a definitively rejected inline-edit journal", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatInlineEditDelivery(
			"session-edit-rejected",
			{
				turnId: "turn-1",
				text: "keep rejected edit",
				content: [],
				clientMessageId: "edit-rejected-1",
			},
			storage,
		);
		expect(prepared.ok).toBe(true);

		expect(
			clearRejectedChatInlineEditDelivery(
				"session-edit-rejected",
				"edit-rejected-1",
				prepared.mutation!.revision,
				storage,
			),
		).toMatchObject({ ok: true });
		const restored = readChatSessionDraft("session-edit-rejected", storage);
		expect(restored.inlineEdit?.text).toBe("keep rejected edit");
		expect(restored.inlineEditDelivery).toBeUndefined();
	});

	it("explicitly abandons only an uncertain inline-edit journal", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatInlineEditDelivery(
			"session-edit-uncertain",
			{
				turnId: "turn-1",
				text: "possibly delivered edit",
				content: [{ type: "image", name: "preserved.png" }],
				clientMessageId: "edit-uncertain-1",
			},
			storage,
		);
		expect(prepared.ok).toBe(true);

		expect(
			clearUncertainChatInlineEditDelivery(
				"session-edit-uncertain",
				"edit-uncertain-1",
				prepared.mutation!.revision,
				storage,
			),
		).toMatchObject({ ok: true });
		const restored = readChatSessionDraft("session-edit-uncertain", storage);
		expect(restored.inlineEdit).toMatchObject({
			turnId: "turn-1",
			text: "possibly delivered edit",
			content: [{ type: "image", name: "preserved.png" }],
		});
		expect(restored.inlineEditDelivery).toBeUndefined();
	});

	it("clears only the accepted delivery journal when a later inline edit exists", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatInlineEditDelivery(
			"session-later-edit",
			{
				turnId: "turn-1",
				text: "submitted edit",
				content: [],
				clientMessageId: "submitted-edit-1",
			},
			storage,
		);
		expect(prepared.ok).toBe(true);
		writeChatInlineEdit(
			"session-later-edit",
			{ turnId: "turn-1", text: "newer edit", content: [] },
			storage,
		);

		expect(
			clearAcceptedChatInlineEdit(
				"session-later-edit",
				prepared.mutation!.revision,
				storage,
			),
		).toMatchObject({ ok: true, cleared: false });
		const restored = readChatSessionDraft("session-later-edit", storage);
		expect(restored.inlineEdit?.text).toBe("newer edit");
		expect(restored.inlineEditDelivery).toBeUndefined();
	});

	it("keeps only in-flight mutation ownership across remounts and evicts it once settled", () => {
		const storage = new MemoryStorage();
		const sessionId = "runtime-session-a";
		const revision = writeChatComposerText(sessionId, "send once", storage).draft.composer.revision;
		const unsubscribeFirstMount = subscribeChatDraftRuntime(sessionId, () => undefined);
		const token = beginChatComposerMutation(sessionId);
		expect(token).toBeTypeOf("symbol");
		expect(beginChatComposerMutation(sessionId)).toBeUndefined();
		expect(getChatComposerMutation(sessionId).pending).toBe(true);
		expect(getChatComposerMutation("runtime-session-b").pending).toBe(false);

		unsubscribeFirstMount();
		expect(getChatComposerMutation(sessionId).pending).toBe(true);
		const unsubscribeRemount = subscribeChatDraftRuntime(sessionId, () => undefined);
		cancelChatComposerMutation(sessionId, Symbol("stale"));
		expect(getChatComposerMutation(sessionId).pending).toBe(true);
		const result = clearAcceptedChatComposer(sessionId, revision, storage);
		finishChatComposerMutation(sessionId, token!, revision, result);
		expect(getChatComposerMutation(sessionId)).toMatchObject({
			pending: false,
			accepted: { revision, result: { ok: true, cleared: true } },
		});

		const inlineToken = beginChatInlineEditMutation(sessionId);
		expect(inlineToken).toBeTypeOf("symbol");
		expect(getChatInlineEditMutation(sessionId).pending).toBe(true);
		cancelChatInlineEditMutation(sessionId, inlineToken!);
		expect(getChatInlineEditMutation(sessionId)).toEqual({ pending: false });

		acknowledgeChatComposerMutation(
			sessionId,
			getChatComposerMutation(sessionId).accepted!.sequence,
		);
		unsubscribeRemount();
		expect(getChatComposerMutation(sessionId)).toEqual({ pending: false });
		expect(getChatInlineEditMutation(sessionId)).toEqual({ pending: false });
	});

	it("keeps an accepted send when the old passive cleanup runs before the replacement subscribes", () => {
		const storage = new MemoryStorage();
		const sessionId = "runtime-old-cleanup-before-new-subscribe";
		const revision = writeChatComposerText(sessionId, "send exactly once", storage).draft
			.composer.revision;
		const unsubscribeFirstMount = subscribeChatDraftRuntime(sessionId, () => undefined);
		const token = beginChatComposerMutation(sessionId)!;

		// React has rendered the replacement from this in-flight snapshot, but its
		// passive subscription is not installed yet. The request settles while the
		// old subscription still owns the runtime.
		expect(getChatComposerMutation(sessionId)).toEqual({ pending: true });
		const result = clearAcceptedChatComposer(sessionId, revision, storage);
		finishChatComposerMutation(sessionId, token, revision, result);
		expect(getChatComposerMutation(sessionId).accepted?.result).toBe(result);

		// Passive unmount cleanup precedes passive mount subscription. It must not
		// discard the receipt that reconciles the replacement's stale render.
		unsubscribeFirstMount();
		const unsubscribeRemount = subscribeChatDraftRuntime(sessionId, () => undefined);
		expect(getChatComposerMutation(sessionId).accepted?.result).toBe(result);
		acknowledgeChatComposerMutation(
			sessionId,
			getChatComposerMutation(sessionId).accepted!.sequence,
		);
		expect(getChatComposerMutation(sessionId)).toEqual({ pending: false });
		unsubscribeRemount();
	});

	it("keeps an accepted send when a task elapses between replacement render and subscribe", () => {
		vi.useFakeTimers();
		try {
			const storage = new MemoryStorage();
			const sessionId = "runtime-task-between-render-and-subscribe";
			const revision = writeChatComposerText(sessionId, "accepted", storage).draft.composer
				.revision;
			const token = beginChatComposerMutation(sessionId)!;
			const result = clearAcceptedChatComposer(sessionId, revision, storage);
			finishChatComposerMutation(sessionId, token, revision, result);

			// useSyncExternalStore reads during render, then React may yield to other
			// tasks for an arbitrary duration before installing the subscription.
			expect(getChatComposerMutation(sessionId).accepted?.result).toBe(result);
			vi.runOnlyPendingTimers();
			const unsubscribeRemount = subscribeChatDraftRuntime(sessionId, () => undefined);
			expect(getChatComposerMutation(sessionId).accepted?.result).toBe(result);
			acknowledgeChatComposerMutation(
				sessionId,
				getChatComposerMutation(sessionId).accepted!.sequence,
			);
			expect(getChatComposerMutation(sessionId)).toEqual({ pending: false });
			unsubscribeRemount();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not let a stale acknowledgement clear a newer accepted send", () => {
		const storage = new MemoryStorage();
		const sessionId = "runtime-stale-acknowledgement";
		const firstRevision = writeChatComposerText(sessionId, "first send", storage).draft.composer
			.revision;
		const firstToken = beginChatComposerMutation(sessionId)!;
		finishChatComposerMutation(
			sessionId,
			firstToken,
			firstRevision,
			clearAcceptedChatComposer(sessionId, firstRevision, storage),
		);
		const firstSequence = getChatComposerMutation(sessionId).accepted!.sequence;
		expect(beginChatComposerMutation(sessionId)).toBeUndefined();

		const secondRevision = writeChatComposerText(sessionId, "second send", storage).draft.composer
			.revision;
		const secondToken = beginChatComposerMutation(sessionId)!;
		finishChatComposerMutation(
			sessionId,
			secondToken,
			secondRevision,
			clearAcceptedChatComposer(sessionId, secondRevision, storage),
		);
		const secondReceipt = getChatComposerMutation(sessionId).accepted!;
		expect(secondReceipt.sequence).toBeGreaterThan(firstSequence);

		acknowledgeChatComposerMutation(sessionId, firstSequence);
		expect(getChatComposerMutation(sessionId).accepted).toBe(secondReceipt);
		acknowledgeChatComposerMutation(sessionId, secondReceipt.sequence);
		expect(getChatComposerMutation(sessionId)).toEqual({ pending: false });
	});

	it("keeps more than 64 delayed composer and inline handoffs until each replacement acknowledges", () => {
		const storage = new MemoryStorage();
		const sessionIds = Array.from(
			{ length: 65 },
			(_, index) => `runtime-delayed-handoff-${index}`,
		);
		for (const sessionId of sessionIds) {
			const composerRevision = writeChatComposerText(sessionId, "accepted", storage).draft.composer
				.revision;
			const inlineRevision = writeChatInlineEdit(
				sessionId,
				{ turnId: "turn-1", text: "accepted edit", content: [] },
				storage,
			).draft.inlineEdit!.revision;
			const unsubscribeOldSurface = subscribeChatDraftRuntime(sessionId, () => undefined);
			const composerToken = beginChatComposerMutation(sessionId)!;
			const inlineToken = beginChatInlineEditMutation(sessionId)!;
			// The replacement has rendered from the in-flight snapshot, but its passive
			// subscription is deliberately delayed until every request below settles.
			expect(getChatComposerMutation(sessionId)).toEqual({ pending: true });
			expect(getChatInlineEditMutation(sessionId)).toEqual({ pending: true });
			finishChatComposerMutation(
				sessionId,
				composerToken,
				composerRevision,
				clearAcceptedChatComposer(sessionId, composerRevision, storage),
			);
			finishChatInlineEditMutation(
				sessionId,
				inlineToken,
				inlineRevision,
				clearAcceptedChatInlineEdit(sessionId, inlineRevision, storage),
			);
			unsubscribeOldSurface();
		}

		for (const sessionId of sessionIds) {
			const unsubscribeReplacement = subscribeChatDraftRuntime(sessionId, () => undefined);
			const acceptedComposer = getChatComposerMutation(sessionId).accepted;
			const acceptedInline = getChatInlineEditMutation(sessionId).accepted;
			expect(acceptedComposer).toBeDefined();
			expect(acceptedInline).toBeDefined();
			acknowledgeChatComposerMutation(sessionId, acceptedComposer!.sequence);
			expect(getChatComposerMutation(sessionId)).toEqual({ pending: false });
			expect(getChatInlineEditMutation(sessionId).accepted).toBe(acceptedInline);
			acknowledgeChatInlineEditMutation(sessionId, acceptedInline!.sequence);
			expect(getChatInlineEditMutation(sessionId)).toEqual({ pending: false });
			unsubscribeReplacement();

			const unsubscribeLaterMount = subscribeChatDraftRuntime(sessionId, () => undefined);
			expect(getChatComposerMutation(sessionId)).toEqual({ pending: false });
			expect(getChatInlineEditMutation(sessionId)).toEqual({ pending: false });
			unsubscribeLaterMount();
		}
	});

	it("evicts an acknowledged failed-clear receipt after the final subscriber leaves", () => {
		const backing = new MemoryStorage();
		const sessionId = "runtime-failed-clear";
		const revision = writeChatComposerText(sessionId, "accepted but still durable", backing).draft
			.composer.revision;
		const removalFailure: DraftStorage = {
			getItem: backing.getItem.bind(backing),
			setItem: backing.setItem.bind(backing),
			removeItem: () => {
				throw new DOMException("blocked", "SecurityError");
			},
		};
		const unsubscribe = subscribeChatDraftRuntime(sessionId, () => undefined);
		const token = beginChatComposerMutation(sessionId);
		const result = clearAcceptedChatComposer(sessionId, revision, removalFailure);
		expect(result).toMatchObject({
			ok: false,
			cleared: false,
			draft: { composer: { text: "accepted but still durable" } },
		});
		finishChatComposerMutation(sessionId, token!, revision, result);
		expect(getChatComposerMutation(sessionId).accepted?.result).toBe(result);

		acknowledgeChatComposerMutation(
			sessionId,
			getChatComposerMutation(sessionId).accepted!.sequence,
		);
		unsubscribe();
		expect(getChatComposerMutation(sessionId)).toEqual({ pending: false });
	});

	it("waits for every mutation receipt to be acknowledged before evicting an unmounted runtime", () => {
		const storage = new MemoryStorage();
		const sessionId = "runtime-two-pending-mutations";
		const composerRevision = writeChatComposerText(sessionId, "send once", storage).draft
			.composer.revision;
		const inlineRevision = writeChatInlineEdit(
			sessionId,
			{ turnId: "turn-1", text: "edit once", content: [] },
			storage,
		).draft.inlineEdit!.revision;
		const unsubscribe = subscribeChatDraftRuntime(sessionId, () => undefined);
		const composerToken = beginChatComposerMutation(sessionId)!;
		const inlineToken = beginChatInlineEditMutation(sessionId)!;
		unsubscribe();

		finishChatComposerMutation(
			sessionId,
			composerToken,
			composerRevision,
			clearAcceptedChatComposer(sessionId, composerRevision, storage),
		);
		expect(getChatComposerMutation(sessionId).accepted?.revision).toBe(composerRevision);
		expect(getChatInlineEditMutation(sessionId).pending).toBe(true);

		finishChatInlineEditMutation(
			sessionId,
			inlineToken,
			inlineRevision,
			clearAcceptedChatInlineEdit(sessionId, inlineRevision, storage),
		);
		expect(getChatComposerMutation(sessionId).accepted?.revision).toBe(composerRevision);
		expect(getChatInlineEditMutation(sessionId).accepted?.revision).toBe(inlineRevision);

		acknowledgeChatComposerMutation(
			sessionId,
			getChatComposerMutation(sessionId).accepted!.sequence,
		);
		expect(getChatComposerMutation(sessionId)).toEqual({ pending: false });
		expect(getChatInlineEditMutation(sessionId).accepted?.revision).toBe(inlineRevision);
		acknowledgeChatInlineEditMutation(
			sessionId,
			getChatInlineEditMutation(sessionId).accepted!.sequence,
		);
		expect(getChatComposerMutation(sessionId)).toEqual({ pending: false });
		expect(getChatInlineEditMutation(sessionId)).toEqual({ pending: false });
	});

	it("does not let a deleted runtime's late unsubscribe evict a later in-flight owner", () => {
		const storage = new MemoryStorage();
		const deleted: ChatDraftScope = {
			sessionId: "runtime-recreated-session",
			incarnation: "2026-08-25T09:00:00.000Z",
		};
		const replacement: ChatDraftScope = {
			sessionId: deleted.sessionId,
			incarnation: "2026-08-26T09:00:00.000Z",
		};
		expect(activateChatDraftScope(deleted, storage)).toMatchObject({ ok: true });
		const unsubscribeDeletedRuntime = subscribeChatDraftRuntime(deleted, () => undefined);
		expect(activateChatDraftScope(replacement, storage)).toMatchObject({
			ok: true,
			replaced: true,
		});

		const laterToken = beginChatComposerMutation(deleted);
		expect(laterToken).toBeTypeOf("symbol");
		unsubscribeDeletedRuntime();
		expect(getChatComposerMutation(deleted).pending).toBe(true);

		cancelChatComposerMutation(deleted, laterToken!);
		expect(getChatComposerMutation(deleted)).toEqual({ pending: false });
	});

	it("does not revise a draft for equivalent attachment metadata", () => {
		const storage = new MemoryStorage();
		const attachment = {
			id: "attachment-equivalent",
			path: ".ao/attachments/equivalent.png",
			name: "equivalent.png",
			mimeType: "image/png",
			bytes: 42,
		};
		const first = writeChatAttachments("attachment-equivalence", [attachment], storage);
		const equivalent = writeChatAttachments(
			"attachment-equivalence",
			[{ ...attachment }],
			storage,
		);

		expect(equivalent.ok).toBe(true);
		expect(equivalent.draft.composer.revision).toBe(first.draft.composer.revision);
	});
});

it("preserves captured file annotations through migration, edits and rejected delivery, then clears acceptance", () => {
 const storage = new MemoryStorage();
 const scope = {sessionId:"file-annotation-lifecycle", incarnation:"one"};
 const ref = captureFileReference({path:"src/a.ts", side:"file", line:1,endLine:1,lines:[{kind:"context",oldNo:1,newNo:1,text:"original();"}]},scope.sessionId);
 writeChatComposerText(scope,"question",storage);
 for (const [key,raw] of storage.values) { if(raw.includes('"composer"')) storage.setItem(key,JSON.stringify({...JSON.parse(raw),schemaVersion:2})); }
 expect(readChatSessionDraft(scope,storage).schemaVersion).toBe(3);
 expect(writeChatFileReferences(scope,[ref],storage).ok).toBe(true);
 writeChatComposerText(scope,"edited question",storage);
 writeChatAttachments(scope,[],storage);
 expect(readChatSessionDraft(scope,storage).composer.fileReferences).toEqual([ref]);
 const input = {kind:"send" as const,composerText:"edited question",requestText:"edited question",attachments:[],fileReferences:[ref],clientMessageId:"receipt",optimistic:true};
 const prepared=prepareChatComposerDelivery(scope,input,storage);
 expect(prepared.ok).toBe(true);
 expect(prepared.draft.composer.delivery?.fileReferences).toEqual([ref]);
 expect(prepared.draft.composer.delivery?.draft).toBeUndefined();
 clearRejectedChatComposerDelivery(scope,"receipt",prepared.draft.composer.revision,storage);
 expect(readChatSessionDraft(scope,storage).composer.fileReferences).toEqual([ref]);
 const retry=prepareChatComposerDelivery(scope,input,storage);
 clearAcceptedChatComposer(scope,retry.draft.composer.revision,storage);
 expect(readChatSessionDraft(scope,storage).composer.fileReferences ?? []).toEqual([]);
});

it("acceptance removes only delivered annotations when a newer draft exists",()=>{
 const storage=new MemoryStorage();const scope="newer-file-draft";
 const ref=captureFileReference({path:"a.ts",side:"file",line:1,endLine:1,lines:[{kind:"context",oldNo:1,newNo:1,text:"captured();"}]},scope);
 const next={...ref,id:"next-selection"};
 writeChatComposerText(scope,"first question",storage);writeChatFileReferences(scope,[ref],storage);
 const prepared=prepareChatComposerDelivery(scope,{kind:"send",composerText:"first question",requestText:"first question",attachments:[],fileReferences:[ref],clientMessageId:"first"},storage);
 writeChatComposerText(scope,"next question",storage);writeChatFileReferences(scope,[ref,next],storage);
 clearAcceptedChatComposer(scope,prepared.draft.composer.revision,storage);
 const draft=readChatSessionDraft(scope,storage);
 expect(draft.composer.text).toBe("next question");expect(draft.composer.fileReferences).toEqual([next]);
});

it("restores a question and mixed-side file selection whose new line precedes its old line number", () => {
 const storage = new MemoryStorage();
 const scope = {sessionId:"mixed-side-reload",incarnation:"one"};
 const ref = captureFileReference({path:"a.ts",side:"old",endSide:"new",line:10,endLine:9,lines:[{kind:"del",side:"old",oldNo:10,newNo:null,text:"removed();"},{kind:"context",side:"new",oldNo:11,newNo:9,text:"context();"}]},scope.sessionId);
 expect(writeChatComposerText(scope,"keep my question",storage).ok).toBe(true);
 expect(writeChatFileReferences(scope,[ref],storage).ok).toBe(true);
 expect(readChatSessionDraft(scope,storage).composer.text).toBe("keep my question");
 expect(readChatSessionDraft(scope,storage).composer.fileReferences).toEqual([ref]);
 const prepared=prepareChatComposerDelivery(scope,{kind:"send",composerText:"keep my question",requestText:"keep my question",attachments:[],fileReferences:[ref],clientMessageId:"mixed-receipt"},storage);
 expect(prepared.ok).toBe(true);
 expect(readChatSessionDraft(scope,storage).composer.delivery?.fileReferences).toEqual([ref]);
});

describe("unsent composer sends", () => {
	const sent = { id: "sent", path: ".ao/attachments/sent.png", name: "sent.png", mimeType: "image/png", bytes: 4 };
	const input = {
		kind: "send" as const, optimistic: true,
		composerText: "old long paste", attachments: [sent],
		requestText: "old long paste\n\nAttached files:\n- .ao/attachments/sent.png",
		clientMessageId: "unsent-1",
	};

	it("parks an unanswered send beside the next draft, then retries it with the same id", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatComposerDelivery("park", input, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		writeChatComposerText("park", "yo", storage);

		const parked = parkChatComposerDelivery("park", input.clientMessageId, storage);
		expect(parked.ok).toBe(true);
		const draft = readChatSessionDraft("park", storage);
		expect(draft.composer).toMatchObject({ text: "yo" });
		expect(draft.composer.delivery).toBeUndefined();
		expect(draft.unsent).toMatchObject({ clientMessageId: "unsent-1", requestText: input.requestText, draft: { text: "old long paste", attachments: [sent] } });

		// A new message can now be prepared while the old one waits.
		const nextSend = prepareChatComposerDelivery("park", { ...input, composerText: "yo", attachments: [], requestText: "yo", clientMessageId: "next-1" }, storage);
		expect(nextSend).toMatchObject({ ok: true, recovered: false, mutation: { clientMessageId: "next-1" } });
		expect(readChatSessionDraft("park", storage).unsent?.clientMessageId).toBe("unsent-1");
		expect(clearAcceptedChatComposer("park", nextSend.ok ? nextSend.mutation.revision : -1, storage).ok).toBe(true);

		const revived = reviveUnsentChatComposerDelivery("park", "unsent-1", storage);
		expect(revived.ok).toBe(true);
		expect(revived.draft.unsent).toBeUndefined();
		const retry = prepareChatComposerDelivery("park", { ...input, clientMessageId: "ignored" }, storage);
		expect(retry).toMatchObject({ ok: true, recovered: true, mutation: { clientMessageId: "unsent-1" } });
	});

	it("takes the composer text along when the send kept no copy of its own", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatComposerDelivery("park-locked", { ...input, optimistic: false }, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		expect(prepared.draft.composer.text).toBe("old long paste");

		expect(parkChatComposerDelivery("park-locked", input.clientMessageId, storage).ok).toBe(true);
		const draft = readChatSessionDraft("park-locked", storage);
		expect(draft.composer).toMatchObject({ text: "", attachments: [] });
		expect(draft.unsent?.draft).toEqual({ text: "old long paste", attachments: [sent] });
	});

	it("never parks a send that is still being sent, a steer, an excerpt send, or into a taken slot", () => {
		const storage = new MemoryStorage();
		const token = beginChatComposerMutation("park-live")!;
		const prepared = prepareChatComposerDelivery("park-live", input, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		expect(parkChatComposerDelivery("park-live", input.clientMessageId, storage).ok).toBe(false);
		cancelChatComposerMutation("park-live", token);
		expect(parkChatComposerDelivery("park-live", input.clientMessageId, storage).ok).toBe(true);

		const second = prepareChatComposerDelivery("park-live", { ...input, clientMessageId: "unsent-2" }, storage);
		if (!second.ok) throw new Error("Failed to prepare second delivery");
		expect(parkChatComposerDelivery("park-live", "unsent-2", storage).ok).toBe(false);
		expect(readChatSessionDraft("park-live", storage).composer.delivery?.clientMessageId).toBe("unsent-2");

		const steer = prepareChatComposerDelivery("park-steer", { ...input, kind: "steer" }, storage);
		if (!steer.ok) throw new Error("Failed to prepare steer");
		expect(parkChatComposerDelivery("park-steer", input.clientMessageId, storage).ok).toBe(false);

		const excerpts = [{ id: "excerpt-1", conversationId: "c", messageId: "m", revision: 1, text: "quoted", role: "assistant" as const }];
		const excerpt = prepareChatComposerDelivery("park-excerpt", { ...input, excerpts }, storage);
		if (!excerpt.ok) throw new Error("Failed to prepare excerpt send");
		expect(parkChatComposerDelivery("park-excerpt", input.clientMessageId, storage).ok).toBe(false);
	});

	it("discards the unsent message and can put it back once", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatComposerDelivery("discard", input, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		parkChatComposerDelivery("discard", input.clientMessageId, storage);
		const unsent = readChatSessionDraft("discard", storage).unsent!;

		expect(discardUnsentChatComposerDelivery("discard", "unsent-1", storage).ok).toBe(true);
		expect(readChatSessionDraft("discard", storage).unsent).toBeUndefined();
		expect(storage.values.size).toBe(1);

		expect(restoreUnsentChatComposerDelivery("discard", unsent, storage).ok).toBe(true);
		expect(readChatSessionDraft("discard", storage).unsent).toEqual(unsent);
		expect(restoreUnsentChatComposerDelivery("discard", unsent, storage).ok).toBe(false);
	});

	it("survives the composer's own writes and rejects a malformed unsent record", () => {
		const storage = new MemoryStorage();
		const prepared = prepareChatComposerDelivery("keep", input, storage);
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		parkChatComposerDelivery("keep", input.clientMessageId, storage);
		writeChatComposerText("keep", "typing", storage);
		writeChatAttachments("keep", [], storage);
		expect(readChatSessionDraft("keep", storage).unsent?.clientMessageId).toBe("unsent-1");

		const key = [...storage.values.keys()].find((name) => name.startsWith("ao.chat.draft:"))!;
		const stored = JSON.parse(storage.values.get(key)!);
		storage.values.set(key, JSON.stringify({ ...stored, unsent: { ...stored.unsent, draft: undefined } }));
		expect(readChatSessionDraft("keep", storage).unsent).toBeUndefined();
	});
});

it("keeps a delivery's canvas comment ids, so a recovered send still marks them sent", () => {
	const storage = new MemoryStorage();
	const scope = "canvas-comments-delivery";
	writeChatComposerText(scope, "fix these", storage);
	const prepared = prepareChatComposerDelivery(scope, { kind: "send", composerText: "fix these", requestText: "[comments] fix these", attachments: [], canvasCommentIds: ["c1", "c2"], clientMessageId: "canvas" }, storage);
	expect(prepared.ok && prepared.mutation.canvasCommentIds).toEqual(["c1", "c2"]);
	// A remounted composer recovers the saved delivery without the ids it formatted.
	expect(readChatSessionDraft(scope, storage).composer.delivery?.canvasCommentIds).toEqual(["c1", "c2"]);
	const recovered = prepareChatComposerDelivery(scope, { kind: "send", composerText: "fix these", requestText: "[comments] fix these", attachments: [], canvasCommentIds: [], clientMessageId: "canvas" }, storage);
	expect(recovered.ok && recovered.recovered && recovered.mutation.canvasCommentIds).toEqual(["c1", "c2"]);
	expect(chatDraftCanvasCommentIds(scope, storage)).toEqual(["c1", "c2"]);
	// Parked in the unsent strip, the message still keeps them from another one.
	expect(parkChatComposerDelivery(scope, "canvas", storage).ok).toBe(true);
	expect(chatDraftCanvasCommentIds(scope, storage)).toEqual(["c1", "c2"]);
});

 it("keeps a fresh-session receipt through recovery and restores its reset after refusal", () => {
	const scope = "reset-recovery";
	const storage = new MemoryStorage();
	expect(writeChatComposerResetContext(scope, true, storage).ok).toBe(true);
	expect(readChatSessionDraft(scope, storage).composer.resetContext).toBe(true);
	writeChatComposerText(scope, "fresh message", storage);
	const prepared = prepareChatComposerDelivery(scope, { resetContext: true, kind: "send", optimistic: true, composerText: "fresh message", attachments: [], requestText: "fresh message", clientMessageId: "fresh-id" }, storage);
	expect(prepared.ok).toBe(true);
	expect(readChatSessionDraft(scope, storage).composer.resetContext).toBeUndefined();
	expect(readChatSessionDraft(scope, storage).composer.delivery?.resetContext).toBe(true);
	const retry = prepareChatComposerDelivery(scope, { kind: "send", composerText: "", attachments: [], requestText: "", clientMessageId: "other-id" }, storage);
	expect(retry.mutation).toMatchObject({ resetContext: true, clientMessageId: "fresh-id" });
	const rejected = clearRejectedChatComposerDelivery(scope, "fresh-id", prepared.mutation!.revision, storage);
	expect(rejected.draft.composer).toMatchObject({ resetContext: true, text: "fresh message" });
 });

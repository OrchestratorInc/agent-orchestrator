import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-crypto", async () => { const { createHash } = await import("node:crypto"); return { CryptoDigestAlgorithm: { SHA256: "SHA-256" }, digestStringAsync: async (_algorithm: string, data: string) => createHash("sha256").update(data).digest("hex") }; });
const saved = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: vi.fn(async (key: string) => saved.get(key) ?? null),
		setItem: vi.fn(async (key: string, value: string) => { saved.set(key, value); }),
		removeItem: vi.fn(async (key: string) => { saved.delete(key); }),
	},
}));

import { afterDraftWrites, attachmentFingerprint, clearPendingSend, failedSendBanner, needsAttachmentRecovery, pendingDraft, pendingSendConflict, pendingSendKey, readPendingSend, receivedAsSameMessage, reservePendingSend, retriedDraft } from "./pendingSend";

beforeEach(() => saved.clear());

describe("pending Chat send", () => {
	it("reserves a single message when a reopened chat sends during the first storage read", async () => {
		const key = pendingSendKey("host", "reopening");
		const storage = (await import("@react-native-async-storage/async-storage")).default;
		let start!: () => void;
		const started = new Promise<void>((resolve) => { start = resolve; });
		let finish!: () => void;
		const reading = new Promise<void>((resolve) => { finish = resolve; });
		vi.mocked(storage.getItem).mockImplementationOnce(async () => { start(); await reading; return null; });
		const first = { id: "first", draftText: "One", text: "One", hasAttachments: false };
		const reservation = reservePendingSend(key, first);
		await started;
		const ready = Promise.allSettled([
			reservation,
			reservePendingSend(key, { id: "second", draftText: "Two", text: "Two", hasAttachments: false }),
		]);
		finish();
		expect(await ready).toMatchObject([{ status: "fulfilled", value: first }, { status: "rejected" }]);
		expect(await readPendingSend(key)).toEqual(first);
	});

	it("persists exact excerpt references through relaunch and reuses the original delivery", async () => {
		const key = pendingSendKey("host", "session");
		const excerpts = [{ conversationId: "conversation", messageId: "response", revision: 3, text: "Title\n• Bullet" }];
		const candidate = { id: "first", draftText: JSON.stringify({ text: "Explain", excerpts }), text: "Explain", excerpts, hasAttachments: false };
		await reservePendingSend(key, candidate);
		expect(await readPendingSend(key)).toEqual(candidate);
		expect(await reservePendingSend(key, { ...candidate, id: "new" })).toEqual(candidate);
		await expect(reservePendingSend(key, { ...candidate, draftText: "different reference" })).rejects.toThrow("previous message");
	});

	it("restores a saved send with more than eight excerpts", async () => {
		const key = pendingSendKey("host", "many-excerpts");
		const excerpts = Array.from({ length: 12 }, (_, index) => ({ conversationId: "conversation", messageId: "response", revision: 3, text: `Selection ${index}` }));
		const candidate = { id: "many", draftText: JSON.stringify({ text: "Compare", excerpts }), text: "Compare", excerpts, hasAttachments: false };
		await reservePendingSend(key, candidate);
		expect(await readPendingSend(key)).toEqual(candidate);
	});

	it("reuses a host-scoped steer ID after acceptance, response loss, and app relaunch", async () => {
		const key = pendingSendKey("host-A", "session-1");
		const accepted = new Set<string>();
		const postSteer = async (candidateId: string) => {
			const pending = await reservePendingSend(key, { id: candidateId, draftText: "Change course", text: "Change course", hasAttachments: false, kind: "steer" });
			if (!accepted.has(pending.id)) {
				accepted.add(pending.id);
				throw new Error("Response lost after the provider accepted guidance");
			}
			return pending;
		};
		await expect(postSteer("first-id")).rejects.toThrow("Response lost");
		const afterRelaunch = await postSteer("new-id");
		expect(afterRelaunch.id).toBe("first-id");
		expect(accepted.size).toBe(1);
		expect(await readPendingSend(key)).toEqual(afterRelaunch);
		expect(await readPendingSend(pendingSendKey("host-B", "session-1"))).toBeNull();
		await expect(reservePendingSend(key, { id: "send-id", draftText: "Change course", text: "Change course", hasAttachments: false, kind: "send" })).rejects.toThrow("previous message");
	});

	it("reuses the accepted message ID after the response was lost and the screen remounted", async () => {
		const key = "ao.chat.pending.host-A.session-1";
		const accepted = new Set<string>();
		const post = async (id: string) => {
			const pending = await reservePendingSend(key, { id, draftText: "Fix it", text: "Fix it", hasAttachments: false });
			if (!accepted.has(pending.id)) {
				accepted.add(pending.id);
				throw new Error("Response lost after the daemon accepted the turn");
			}
			return pending;
		};
		await expect(post("accepted")).rejects.toThrow("Response lost");
		// A new hook instance generates a new candidate ID after app relaunch.
		const afterRelaunch = await post("new-id");
		expect(afterRelaunch.id).toBe("accepted");
		expect(accepted.size).toBe(1);
		expect(await readPendingSend(key)).toEqual(afterRelaunch);
	});

	it("blocks a different draft until the uncertain message is resolved", async () => {
		const key = "ao.chat.pending.host-A.session-1";
		await reservePendingSend(key, { id: "first", draftText: "Fix A", text: "Fix A", hasAttachments: false });
		await expect(reservePendingSend(key, { id: "second", draftText: "Fix B", text: "Fix B", hasAttachments: false })).rejects.toThrow("previous message");
		await clearPendingSend(key, "first");
		expect((await reservePendingSend(key, { id: "second", draftText: "Fix B", text: "Fix B", hasAttachments: false })).id).toBe("second");
	});

	// Same text, new pick: the earlier record must not carry its old switch.
	it("refuses to reuse an uncertain send for a different agent or model", async () => {
		const key = pendingSendKey("host", "switch");
		const toCodex = { id: "first", draftText: "carry on", text: "carry on", hasAttachments: false, kind: "send" as const, providerSwitch: { targetHarness: "codex", model: "gpt-6-sol" } };
		await reservePendingSend(key, toCodex);
		await expect(reservePendingSend(key, { ...toCodex, id: "pi", providerSwitch: { targetHarness: "pi" } })).rejects.toThrow("different agent or model");
		await expect(reservePendingSend(key, { ...toCodex, id: "model", providerSwitch: { targetHarness: "codex" } })).rejects.toThrow("different agent or model");
		const { providerSwitch: _dropped, ...plain } = toCodex;
		await expect(reservePendingSend(key, { ...plain, id: "running-agent" })).rejects.toThrow("different agent or model");
		expect(await reservePendingSend(key, { ...toCodex, id: "same-pick" })).toEqual(toCodex);
		expect(await readPendingSend(key)).toEqual(toCodex);
	});

	// A send with Ultracode's prefix keeps the draft as typed, through relaunch,
	// for its retry's completion to match the composer against.
	it("keeps the draft as typed beside what was sent", async () => {
		const key = pendingSendKey("host", "typed");
		const record = { id: "first", ...pendingDraft("Ultracode:\nfix it", "fix it"), text: "Ultracode:\nfix it", hasAttachments: false };
		expect(record).toMatchObject({ draftText: "Ultracode:\nfix it", typedDraft: "fix it" });
		await reservePendingSend(key, record);
		const read = await readPendingSend(key);
		expect(read && retriedDraft(read)).toBe("fix it");
		expect(pendingDraft("fix it", "fix it")).toEqual({ draftText: "fix it" });
		saved.set(key, JSON.stringify({ id: "x", draftText: "a", typedDraft: 3, text: "a", hasAttachments: false }));
		await expect(readPendingSend(key)).rejects.toThrow("damaged");
	});

	// Every Resume sends the same prompt; an earlier one's record must not resume another turn.
	it("refuses to reuse an uncertain Resume for a different turn", async () => {
		const key = pendingSendKey("host", "resume");
		const resumeA = { id: "resume-a", draftText: "carry on", text: "carry on", hasAttachments: false, kind: "send" as const, providerSwitch: { targetHarness: "codex", model: "gpt-6-sol", resumeTurnId: "turn-a" } };
		await reservePendingSend(key, resumeA);
		await expect(reservePendingSend(key, { ...resumeA, id: "resume-b", providerSwitch: { ...resumeA.providerSwitch, resumeTurnId: "turn-b" } })).rejects.toThrow("resuming a different request");
		const { resumeTurnId: _dropped, ...plainSwitch } = resumeA.providerSwitch;
		await expect(reservePendingSend(key, { ...resumeA, id: "plain", providerSwitch: plainSwitch })).rejects.toThrow("resuming a different request");
		expect(await reservePendingSend(key, { ...resumeA, id: "retry-a" })).toEqual(resumeA);
	});

	it("treats a damaged Resume turn on a saved send as a damaged record", async () => {
		const key = pendingSendKey("host", "damaged-resume");
		saved.set(key, JSON.stringify({ id: "x", draftText: "a", text: "a", hasAttachments: false, providerSwitch: { targetHarness: "codex", resumeTurnId: 7 } }));
		await expect(readPendingSend(key)).rejects.toThrow("damaged");
	});

	it("treats a damaged switch on a saved send as a damaged record", async () => {
		const key = pendingSendKey("host", "damaged-switch");
		saved.set(key, JSON.stringify({ id: "x", draftText: "a", text: "a", hasAttachments: false, providerSwitch: { model: 3 } }));
		await expect(readPendingSend(key)).rejects.toThrow("damaged");
	});

	it("never reuses an uncertain ID with newly selected attachments", async () => {
		const key = "ao.chat.pending.host-A.session-1";
		await reservePendingSend(key, { id: "first", draftText: "Fix it", text: "Fix it", hasAttachments: false });
		await expect(reservePendingSend(key, { id: "second", draftText: "Fix it", text: "Fix it with photo B", hasAttachments: true })).rejects.toThrow("new attachments");
		await clearPendingSend(key, "first");
		await reservePendingSend(key, { id: "photo-A", draftText: "Fix it", text: "Fix it with photo A", hasAttachments: true });
		await expect(reservePendingSend(key, { id: "photo-B", draftText: "Fix it", text: "Fix it with photo B", hasAttachments: true })).rejects.toThrow("new attachments");
		// Without the original bytes, only a read-only recovery of photo A is safe.
		expect((await reservePendingSend(key, { id: "recover", draftText: "Fix it", text: "Fix it", hasAttachments: false })).id).toBe("photo-A");
	});

	it("still sends when the phone's storage cannot keep the retry record", async () => {
		const key = pendingSendKey("host", "storage-full");
		const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
		vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error("database or disk is full"));
		const candidate = { id: "first", draftText: "Fix it", text: "Fix it", hasAttachments: false };
		await expect(reservePendingSend(key, candidate)).resolves.toEqual(candidate);
		expect(await readPendingSend(key)).toBeNull();
	});

	it("scopes the retry record to both host and conversation", () => {
		expect(pendingSendKey("host-A", "session-1")).not.toBe(pendingSendKey("host-B", "session-1"));
		expect(pendingSendKey("host-A", "session-1")).not.toBe(pendingSendKey("host-A", "session-2"));
		expect(pendingSendKey("a.b", "c")).not.toBe(pendingSendKey("a", "b.c"));
	});

	it("checks a restored attachment send before any text-only POST", () => {
		expect(needsAttachmentRecovery(true, true, false)).toBe(true);
		expect(needsAttachmentRecovery(true, true, true)).toBe(false);
		expect(needsAttachmentRecovery(true, false, false)).toBe(false);
	});

	it("waits for an in-flight draft save before clearing the accepted draft", async () => {
		let draft: string | null = null;
		let completeOld!: () => void;
		void afterDraftWrites("draft-cross-mount", () => new Promise<void>((resolve) => {
			completeOld = () => { draft = "already accepted"; resolve(); };
		}));
		const clearAfterAcceptance = afterDraftWrites("draft-cross-mount", async () => { draft = null; });
		await vi.waitFor(() => expect(completeOld).toBeTypeOf("function"));
		completeOld();
		await clearAfterAcceptance;
		expect(draft).toBeNull();
	});
});

describe("failedSendBanner", () => {
	it("leaves a failed image send in the composer that still holds it", () => {
		expect(failedSendBanner({ state: "failed", hasAttachments: true })).toBe(false);
	});
	it("banners a restored image send and any failed text send", () => {
		expect(failedSendBanner({ state: "failed", hasAttachments: true, restored: true })).toBe(true);
		expect(failedSendBanner({ state: "failed", hasAttachments: false })).toBe(true);
		expect(failedSendBanner({ state: "sending", hasAttachments: false })).toBe(false);
	});
});

describe("receivedAsSameMessage", () => {
	const photo = [{ mimeType: "image/png", data: "aGVsbG8=" }];
	const base = { kind: "send" as const, draftText: "Look at this", hasAttachments: false };
	it("matches the same text with no files", () => {
		expect(receivedAsSameMessage(base, base)).toBe(true);
	});
	it("matches the same files by fingerprint, and only those", async () => {
		const withPhoto = { ...base, hasAttachments: true, attachmentsKey: await attachmentFingerprint(photo) };
		expect(receivedAsSameMessage(withPhoto, { ...withPhoto, attachmentsKey: await attachmentFingerprint([{ mimeType: "image/png", data: "aGVsbG8=" }]) })).toBe(true);
		expect(receivedAsSameMessage(withPhoto, { ...withPhoto, attachmentsKey: await attachmentFingerprint([{ mimeType: "image/png", data: "b3RoZXI=" }]) })).toBe(false);
		// An older record with files has no fingerprint: never taken for a send with files.
		expect(receivedAsSameMessage({ ...withPhoto, attachmentsKey: undefined }, withPhoto)).toBe(false);
	});
	it("tells apart large images that differ in a single character", async () => {
		const big = "A".repeat(200_000);
		const edited = `${big.slice(0, 100_001)}B${big.slice(100_002)}`;
		expect(edited.length).toBe(big.length);
		expect(await attachmentFingerprint([{ mimeType: "image/png", data: big }])).not.toBe(await attachmentFingerprint([{ mimeType: "image/png", data: edited }]));
	});
	it("tells apart embedded files of the same name by their contents", async () => {
		const file = (text: string) => [{ uri: "mobile-attachment://config.json", name: "config.json", mimeType: "application/json", text }];
		expect(await attachmentFingerprint(undefined, file("{\"a\":1}"))).toBe(await attachmentFingerprint(undefined, file("{\"a\":1}")));
		expect(await attachmentFingerprint(undefined, file("{\"a\":1}"))).not.toBe(await attachmentFingerprint(undefined, file("{\"a\":2}")));
	});
	// Every Resume sends the same prompt: a received Resume for one turn is not another turn's.
	it("does not match a Resume for a different turn", () => {
		const resume = (resumeTurnId: string) => ({ ...base, providerSwitch: { targetHarness: "codex", resumeTurnId } });
		expect(receivedAsSameMessage(resume("turn-1"), resume("turn-2"))).toBe(false);
		expect(receivedAsSameMessage(resume("turn-1"), resume("turn-1"))).toBe(true);
	});
	it("does not match, or resend as, a message that mentioned other orchestrators", () => {
		const to = (...ids: string[]) => ({ ...base, botMentions: ids.map((projectId) => ({ projectId, name: projectId })) });
		expect(receivedAsSameMessage(to("qa"), to("bo"))).toBe(false);
		expect(pendingSendConflict(base, to("qa"))).toBeDefined();
		expect(pendingSendConflict(to("qa", "bo"), to("bo", "qa"))).toBeUndefined();
	});
	it("does not match the same text sent to another agent or model", () => {
		expect(receivedAsSameMessage({ ...base, providerSwitch: { targetHarness: "codex" } }, { ...base, providerSwitch: { targetHarness: "claude-code" } })).toBe(false);
		expect(receivedAsSameMessage({ ...base, providerSwitch: { targetHarness: "codex", model: "a" } }, { ...base, providerSwitch: { targetHarness: "codex", model: "b" } })).toBe(false);
	});
});

import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";
import { UnreachableError } from "../connectionError";
import { MachineUnreachableError } from "../machineConnection";
import type { ChatImage } from "./types";

const { request, storage, stored, ApiError } = vi.hoisted(() => {
	const stored = new Map<string, string>();
	class ApiError extends Error {
		constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
	}
	return { request: vi.fn(), stored, ApiError, storage: {
		getItem: vi.fn(async (key: string) => stored.get(key) ?? null),
		setItem: vi.fn(async (key: string, value: string) => { stored.set(key, value); }),
		removeItem: vi.fn(async (key: string) => { stored.delete(key); }),
	} };
});
vi.mock("../api", () => ({ apiRequest: request, ApiError, ATTACHMENT_REQUEST_TIMEOUT_MS: 1 }));
const hashing = vi.hoisted(() => ({ hold: null as null | Promise<void> }));
vi.mock("expo-crypto", async () => { const { createHash } = await import("node:crypto"); return { CryptoDigestAlgorithm: { SHA256: "SHA-256" }, digestStringAsync: async (_algorithm: string, data: string) => { await hashing.hold; return createHash("sha256").update(data).digest("hex"); } }; });
vi.mock("../config", () => ({ machineIdentity: () => "qa-host", authHeaders: () => ({}), httpBase: () => "http://qa-host" }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));
vi.mock("./conversationEvents", () => ({ subscribeConversationEvents: () => () => {} }));
vi.mock("./conversationPoll", () => ({ conversationPollIntervalFor: () => null }));
vi.mock("./savedConversations", () => ({ conversationSaver: { schedule: () => {}, flush: async () => {} }, loadSavedConversation: async () => null }));
import { LOST_SEND_RESEND_DELAYS_MS, LOST_SEND_RESEND_WINDOW_MS, QUIET_READ_FAILURES_BEFORE_ERROR, QUIET_READ_RETRY_MS, SEND_CONNECTION_LOST_COPY, useMobileConversation, type MobileConversation } from "./useConversation";
import { attachmentFingerprint, needsAttachmentRecovery, pendingSendKey, readPendingSend } from "./pendingSend";

const config = {} as ServerConfig;
const images: ChatImage[] = [{ mimeType: "image/png", data: "aGVsbG8=" }];
const key = pendingSendKey("qa-host", "qa-session");
const stagedText = "Look at this\n\n.ao/attachments/old.png";
let renderer: ReactTestRenderer | undefined;
let conversation: MobileConversation;
/** What the machine answers a recovery check with: a status code, or "sent". */
let recovery: "sent" | "CHAT_MESSAGE_NOT_RECEIVED" | "CHAT_STEER_UNCERTAIN";
function Harness() { conversation = useMobileConversation(config, "qa-host", "qa-session"); return null; }

const posts = (suffix: string) => request.mock.calls.filter((call) => call[2]?.method === "POST" && String(call[1]).endsWith(suffix));

async function mountWithFailedSend(record: Record<string, unknown>) {
	stored.set(key, JSON.stringify(record));
	await act(async () => { renderer = create(<Harness />); });
	expect(conversation.pendingSends).toMatchObject([{ id: record.id, state: "failed", restored: true }]);
	request.mockClear();
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	stored.clear(); vi.clearAllMocks(); recovery = "CHAT_MESSAGE_NOT_RECEIVED";
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (path.endsWith("/steer-or-send")) {
			if (recovery !== "sent") throw new ApiError(recovery === "CHAT_MESSAGE_NOT_RECEIVED" ? 404 : 409, "recovery", recovery);
			return { json: async () => ({ outcome: "sent" }) };
		}
		return { json: async () => path.endsWith("/attachments")
			? { paths: [".ao/attachments/new.png"] }
			: init?.method === "POST" ? { turnId: "qa-turn", duplicate: false }
			: { controller: "ready", capabilities: ["images"], messages: [] } };
	});
});
afterEach(async () => { hashing.hold = null; vi.useRealTimers(); if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

it("resends a restored image message that never reached the machine, under its own id", async () => {
	await mountWithFailedSend({ id: "lost-1", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, kind: "send" });
	await act(async () => { await conversation.retrySend("lost-1"); });
	const sent = posts("/messages");
	expect(sent).toHaveLength(1);
	expect(JSON.parse(String(sent[0][2].body))).toMatchObject({ clientMessageId: "lost-1", text: stagedText });
	expect(conversation.pendingSends).toEqual([]);
});

it("keeps the old refusal when the machine cannot say whether it has the message", async () => {
	recovery = "CHAT_STEER_UNCERTAIN";
	await mountWithFailedSend({ id: "lost-2", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, kind: "send" });
	await act(async () => { await expect(conversation.retrySend("lost-2")).rejects.toThrow("This attachment message was not found"); });
	expect(posts("/messages")).toEqual([]);
});

it("does not resend a record from before staging was saved: its files may not be named in the text", async () => {
	await mountWithFailedSend({ id: "lost-3", draftText: "Look at this", text: "Look at this", hasAttachments: true, kind: "send" });
	await act(async () => { await expect(conversation.retrySend("lost-3")).rejects.toThrow("This attachment message was not found"); });
	expect(posts("/messages")).toEqual([]);
});

it("uses a fresh id for a different caption when the removed photo never arrived", async () => {
	await mountWithFailedSend({ id: "removed", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, kind: "send" });
	await act(async () => { await conversation.send("Different caption"); });
	expect(posts("/attachments")).toEqual([]);
	const sent = posts("/messages");
	expect(sent).toHaveLength(1);
	const message = JSON.parse(String(sent[0][2].body));
	expect(message.text).toBe("Different caption");
	expect(message.clientMessageId).toBeTruthy();
	expect(message.clientMessageId).not.toBe("removed");
});

it.each(["photo", "caption"] as const)("accepts one message if the original photo arrives after a miss (%s first)", async (first) => {
	await mountWithFailedSend({ id: "late", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true });
	const accepted = new Map<string, string>();
	const accept = (id: string, text: string) => {
		if (accepted.has(id) && accepted.get(id) !== text) throw new ApiError(409, "different message", "CHAT_MESSAGE_IDEMPOTENCY_CONFLICT");
		accepted.set(id, text);
	};
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (path.endsWith("/steer-or-send") && !accepted.has("late")) throw new ApiError(404, "missing", "CHAT_MESSAGE_NOT_RECEIVED");
		if (path.endsWith("/messages")) {
			if (first === "photo") accept("late", stagedText);
			const message = JSON.parse(String(init?.body));
			accept(message.clientMessageId, message.text);
		}
		return { json: async () => ({ controller: "ready", messages: [], outcome: "sent" }) };
	});
	await act(async () => { await conversation.send("Look at this"); });
	if (first === "caption") expect(() => accept("late", stagedText)).toThrow("different message");
	expect([...accepted.values()]).toEqual([first === "photo" ? stagedText : "Look at this"]);
	expect(posts("/messages")).toHaveLength(1);
	expect(JSON.parse(posts("/messages")[0][2].body)).toMatchObject({ clientMessageId: "late", text: "Look at this" });
});

it("keeps a restored caption retryable until a late photo receipt is confirmed", async () => {
	await mountWithFailedSend({ id: "late", draftText: "Look at this", text: "Look at this", hasAttachments: false, replacesAttachment: true });
	const conflict = new ApiError(409, "different message", "CHAT_MESSAGE_IDEMPOTENCY_CONFLICT");
	recovery = "CHAT_STEER_UNCERTAIN";
	request.mockRejectedValueOnce(conflict);
	await act(async () => { await expect(conversation.retrySend("late")).rejects.toMatchObject({ deliveryUncertain: true }); });
	expect(conversation.pendingSends).toMatchObject([{ id: "late", state: "failed" }]);
	expect(stored.has(key)).toBe(true);
	recovery = "sent";
	request.mockRejectedValueOnce(conflict);
	await act(async () => { await conversation.retrySend("late"); });
	expect(posts("/steer-or-send")).toHaveLength(2);
	expect(conversation.pendingSends).toEqual([]);
});

it("keeps the original Retry if the chat closes during the caption's delivery check", async () => {
	await mountWithFailedSend({ id: "interrupted", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, kind: "send" });
	let finish!: () => void;
	const wait = new Promise<void>((resolve) => { finish = resolve; });
	request.mockImplementationOnce(async () => {
		await wait;
		throw new ApiError(404, "missing", "CHAT_MESSAGE_NOT_RECEIVED");
	});
	let result!: Promise<string>;
	await act(async () => { result = conversation.send("Look at this"); });
	await act(async () => renderer!.unmount());
	await act(async () => {
		finish();
		await expect(result).rejects.toThrow("conversation changed");
	});
	expect(posts("/messages")).toHaveLength(0);
	await act(async () => { renderer = create(<Harness />); });
	expect(conversation.pendingSends).toMatchObject([{ id: "interrupted", state: "failed", text: stagedText }]);
});

it("keeps the staged photo if the chat closes after the miss while storage reads the original", async () => {
	await mountWithFailedSend({ id: "original", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true });
	let finish!: () => void;
	const wait = new Promise<void>((resolve) => { finish = resolve; });
	storage.getItem.mockImplementationOnce(async () => { await wait; return stored.get(key)!; });
	let result!: Promise<string>;
	await act(async () => { result = conversation.send("Look at this"); });
	expect(posts("/steer-or-send")).toHaveLength(1);
	await act(async () => renderer!.unmount());
	await act(async () => {
		finish();
		await expect(result).rejects.toThrow("conversation changed");
	});
	expect(posts("/messages")).toHaveLength(0);
	await act(async () => { renderer = create(<Harness />); });
	expect(conversation.pendingSends).toMatchObject([{ id: "original", text: stagedText, restored: true }]);
});

it.each(["saved", "memory"] as const)("restores only the replacement if the chat reopens while its caption is being saved (%s original)", async (original) => {
	await mountWithFailedSend({ id: "original", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true });
	if (original === "memory") stored.delete(key);
	let finish!: () => void;
	const wait = new Promise<void>((resolve) => { finish = resolve; });
	storage.setItem.mockImplementationOnce(async (name, value) => { await wait; stored.set(name, value); });
	let result!: Promise<string>;
	await act(async () => { result = conversation.send("Look at this"); });
	await act(async () => renderer!.unmount());
	await act(async () => { renderer = create(<Harness />); });
	await act(async () => {
		finish();
		await expect(result).rejects.toThrow("conversation changed");
	});
	expect(posts("/messages")).toHaveLength(0);
	// A rolled-back client must check for the original photo before it retries the caption.
	const legacy = JSON.parse(stored.get(key)!);
	expect(needsAttachmentRecovery(true, legacy.hasAttachments, false)).toBe(true);
	expect(legacy).toMatchObject({ id: "original", text: "Look at this", attachmentsStaged: true });
	const replacement = (await readPendingSend(key))!;
	expect(replacement).toMatchObject({ id: "original", text: "Look at this", hasAttachments: false, replacesAttachment: true });
	expect(conversation.pendingSends).toMatchObject([{ id: replacement.id, text: "Look at this", hasAttachments: false }]);
});

it("leaves the photo retryable if the replacement cannot be saved", async () => {
	await mountWithFailedSend({ id: "photo", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true });
	storage.setItem.mockRejectedValueOnce(new Error("storage full"));
	await act(async () => { await expect(conversation.send("Look at this")).rejects.toThrow("storage full"); });
	expect(posts("/messages")).toHaveLength(0);
	expect(JSON.parse(stored.get(key)!)).toMatchObject({ id: "photo", text: stagedText });
	await act(async () => { await conversation.retrySend("photo"); });
	expect(JSON.parse(posts("/messages")[0][2].body)).toMatchObject({ clientMessageId: "photo", text: stagedText });
});

it("sends a replacement without storage when only memory held the missing photo", async () => {
	await act(async () => { renderer = create(<Harness />); });
	storage.setItem.mockRejectedValueOnce(new Error("storage full"));
	request.mockImplementationOnce(async () => ({ json: async () => ({ paths: [".ao/attachments/old.png"] }) }))
		.mockRejectedValueOnce(new Error("Connection lost."));
	await act(async () => { await expect(conversation.send("Look at this", images)).rejects.toMatchObject({ deliveryUncertain: true }); });
	expect(stored.has(key)).toBe(false);
	const [photo] = conversation.pendingSends;
	expect(photo).toMatchObject({ state: "failed", hasAttachments: true });
	storage.setItem.mockRejectedValueOnce(new Error("storage full"));
	request.mockClear();
	await act(async () => { await conversation.send("Look at this"); });
	const sent = posts("/messages");
	expect(sent).toHaveLength(1);
	const message = JSON.parse(sent[0][2].body);
	expect(message.text).toBe("Look at this");
	expect(message.clientMessageId).toBeTruthy();
	expect(message.clientMessageId).toBe(photo.id);
	expect(conversation.pendingSends).toEqual([]);
});

it.each(["send", "retry"] as const)("allows only the first of Send and Retry while checking a failed photo (%s first)", async (first) => {
	await mountWithFailedSend({ id: "race", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, kind: "send" });
	let finish!: () => void;
	const wait = new Promise<void>((resolve) => { finish = resolve; });
	request.mockImplementationOnce(async () => {
		await wait;
		throw new ApiError(404, "missing", "CHAT_MESSAGE_NOT_RECEIVED");
	});
	const send = () => conversation.send("Look at this");
	const retry = () => conversation.retrySend("race");
	let result!: Promise<unknown>;
	await act(async () => { result = first === "send" ? send() : retry(); });
	expect(posts("/steer-or-send")).toHaveLength(1);
	await act(async () => {
		await expect(first === "send" ? retry() : send()).rejects.toThrow("Wait for the previous message");
	});
	expect(conversation.resolvingSendId).toBe("race");
	await act(async () => { finish(); await result; });
	expect(conversation.resolvingSendId).toBeUndefined();
	expect(posts("/steer-or-send")).toHaveLength(1);
	expect(posts("/messages")).toHaveLength(1);
	expect(JSON.parse(String(posts("/messages")[0][2].body)).text).toBe(first === "send" ? "Look at this" : stagedText);
});

it("does not repeat a caption already received with the photo", async () => {
	recovery = "sent";
	await mountWithFailedSend({ id: "arrived", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, kind: "send" });
	await act(async () => { expect(await conversation.send("Look at this")).toBe("arrived"); });
	expect(posts("/messages")).toEqual([]);
	expect(conversation.pendingSends).toMatchObject([{ id: "arrived" }]);
	expect(request.mock.calls.some(([, path]) => path.includes("/qa-session/conversation?"))).toBe(true);
	expect(JSON.parse(stored.get(key)!)).toMatchObject({ id: "arrived" });
	await act(async () => { await conversation.acknowledgeSend("arrived"); });
	expect(stored.has(key)).toBe(false);
	expect(conversation.pendingSends).toEqual([]);
});

it("keeps the original when delivery is uncertain and the composer no longer has the photo", async () => {
	recovery = "CHAT_STEER_UNCERTAIN";
	await mountWithFailedSend({ id: "uncertain", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, kind: "send" });
	await act(async () => { await expect(conversation.send("Look at this")).rejects.toThrow("Resolve the previous message"); });
	expect(posts("/messages")).toEqual([]);
	expect(conversation.pendingSends).toMatchObject([{ id: "uncertain", state: "failed" }]);
	recovery = "CHAT_MESSAGE_NOT_RECEIVED";
	await act(async () => { await conversation.retrySend("uncertain"); });
	expect(posts("/messages")).toHaveLength(1);
});

it("sends a new image message from the composer once the failed one is known to be missing", async () => {
	await mountWithFailedSend({ id: "lost-4", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, kind: "send" });
	let id = "";
	await act(async () => { id = await conversation.send("Look at this", images); });
	expect(id).not.toBe("lost-4");
	expect(posts("/attachments")).toHaveLength(1);
	expect(JSON.parse(String(posts("/messages")[0][2].body))).toMatchObject({ clientMessageId: id });
	expect(conversation.pendingSends.find((item) => item.id === "lost-4")).toBeUndefined();
});

it("does not send the same message twice when the machine already has it", async () => {
	recovery = "sent";
	await mountWithFailedSend({ id: "landed-1", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, attachmentsKey: await attachmentFingerprint(images), kind: "send" });
	let id = "";
	await act(async () => { id = await conversation.send("Look at this", images); });
	expect(id).toBe("landed-1");
	expect(request.mock.calls.some(([, path]) => path.includes("/qa-session/conversation?"))).toBe(true);
	expect(posts("/attachments")).toEqual([]);
	expect(posts("/messages")).toEqual([]);
	expect(JSON.parse(stored.get(key)!)).toMatchObject({ id });
	storage.removeItem.mockRejectedValueOnce(new Error("storage full"));
	await act(async () => { await expect(conversation.acknowledgeSend(id)).rejects.toThrow("storage full"); });
	await act(async () => { expect(await conversation.send("Look at this", images)).toBe(id); });
	await act(async () => renderer!.unmount());
	await act(async () => { renderer = create(<Harness />); });
	await act(async () => { expect(await conversation.send("Look at this", images)).toBe(id); });
	expect(posts("/attachments")).toEqual([]);
	expect(posts("/messages")).toEqual([]);
	await act(async () => { await conversation.acknowledgeSend(id); });
	expect(stored.has(key)).toBe(false);
	expect(conversation.pendingSends).toEqual([]);
});

it("refuses before uploading anything when the machine cannot say", async () => {
	recovery = "CHAT_STEER_UNCERTAIN";
	await mountWithFailedSend({ id: "lost-5", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, kind: "send" });
	await act(async () => { await expect(conversation.send("Look at this", images)).rejects.toThrow("Resolve the previous message first"); });
	expect(posts("/attachments")).toEqual([]);
	expect(conversation.pendingSends).toMatchObject([{ id: "lost-5", state: "failed" }]);
});

it("saves that an image message's files are on the machine, and says a dropped connection is the cause", async () => {
	await act(async () => { renderer = create(<Harness />); });
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (path.endsWith("/attachments")) return { json: async () => ({ paths: [".ao/attachments/new.png"] }) };
		if (init?.method === "POST") throw new UnreachableError("offline");
		return { json: async () => ({ controller: "ready", capabilities: ["images"], messages: [] }) };
	});
	vi.useFakeTimers();
	let failed: unknown;
	await act(async () => { void conversation.send("Look at this", images).catch((cause) => { failed = cause; }); });
	await act(async () => { await vi.advanceTimersByTimeAsync(LOST_SEND_RESEND_WINDOW_MS + 10_000); });
	expect(failed).toMatchObject({ deliveryUncertain: true });
	expect(JSON.parse(stored.get(key)!)).toMatchObject({ hasAttachments: true, attachmentsStaged: true });
	expect(conversation.pendingSends).toMatchObject([{ state: "failed", error: SEND_CONNECTION_LOST_COPY }]);
	// Sent again by itself while the connection stayed gone (at 0, 1, 4, 10, then
	// every 10 s up to the window's end at 60 s), then given up on.
	expect(posts("/messages")).toHaveLength(9);
});

/** Each POST /messages answered in turn: a thrown error, or accepted. */
async function sendWithAnswers(answers: (Error | "ok")[], botMentions?: { projectId: string; name: string }[]) {
	await act(async () => { renderer = create(<Harness />); });
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (path.endsWith("/steer-or-send") && recovery !== "sent") throw new ApiError(recovery === "CHAT_MESSAGE_NOT_RECEIVED" ? 404 : 409, "recovery", recovery);
		if (init?.method === "POST" && path.endsWith("/messages")) {
			const answer = answers.shift() ?? "ok";
			if (answer !== "ok") throw answer;
			return { json: async () => ({ turnId: "qa-turn", duplicate: false }) };
		}
		return { json: async () => ({ controller: "ready", capabilities: ["images"], messages: [] }) };
	});
	vi.useFakeTimers();
	const outcome: { id?: string; failed?: unknown } = {};
	await act(async () => { void conversation.send("Are you there?", undefined, undefined, undefined, undefined, undefined, undefined, botMentions).then((id) => { outcome.id = id; }, (cause) => { outcome.failed = cause; }); });
	await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
	return outcome;
}

it("sends a text message again by itself when its connection dropped, under the same id", async () => {
	const outcome = await sendWithAnswers([new UnreachableError("offline"), new UnreachableError("timeout"), "ok"]);
	expect(outcome.failed).toBeUndefined();
	const ids = posts("/messages").map((call) => JSON.parse(String(call[2].body)).clientMessageId);
	expect(ids).toHaveLength(3);
	expect(new Set(ids)).toEqual(new Set([outcome.id]));
	expect(conversation.pendingSends).toEqual([]);
});

it("does not send again when the machine answered with an error", async () => {
	const outcome = await sendWithAnswers([new ApiError(400, "bad", "CHAT_BAD_REQUEST")]);
	expect(outcome.failed).toMatchObject({ deliveryUncertain: true });
	expect(posts("/messages")).toHaveLength(1);
	expect(conversation.pendingSends).toMatchObject([{ state: "failed" }]);
});

it("gives a message back whole when the orchestrator it mentions cannot take it", async () => {
	const outcome = await sendWithAnswers([new ApiError(409, "Bo is paused. Unpause it, or remove the mention and send again.", "BOT_PAUSED")], [{ projectId: "p-bo", name: "Bo" }]);
	expect(JSON.parse(String(posts("/messages")[0]![2].body)).botMentions).toEqual([{ projectId: "p-bo", name: "Bo" }]);
	expect(outcome.failed).toMatchObject({ message: "Bo is paused. Unpause it, or remove the mention and send again." });
	expect(outcome.failed).not.toHaveProperty("deliveryUncertain");
	expect(conversation.pendingSends).toEqual([]);
	expect(stored.has(key)).toBe(false);
});

it.each([
	["sent", { sent: true, pending: 0 }],
	["CHAT_MESSAGE_NOT_RECEIVED", { sent: false, uncertain: false, pending: 0 }],
	["CHAT_STEER_UNCERTAIN", { sent: false, uncertain: true, pending: 1 }],
] as const)("asks what became of a mention whose first try went unanswered before the refusal: %s", async (answer, expected) => {
	recovery = answer;
	const outcome = await sendWithAnswers([new UnreachableError("offline"), new ApiError(409, "Bo is paused.", "BOT_PAUSED")], [{ projectId: "p-bo", name: "Bo" }]);
	expect(Boolean(outcome.id)).toBe(expected.sent);
	if (!expected.sent) expect(Boolean((outcome.failed as { deliveryUncertain?: boolean }).deliveryUncertain)).toBe(expected.uncertain);
	expect(conversation.pendingSends).toHaveLength(expected.pending);
	expect(posts("/messages")).toHaveLength(2);
});

it("sends other images with the same text, even when the machine has the earlier message", async () => {
	recovery = "sent";
	await mountWithFailedSend({ id: "landed-2", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, attachmentsKey: await attachmentFingerprint(images), kind: "send" });
	let id = "";
	await act(async () => { id = await conversation.send("Look at this", [{ mimeType: "image/png", data: "b3RoZXI=" }]); });
	expect(id).not.toBe("landed-2");
	expect(posts("/attachments")).toHaveLength(1);
	expect(JSON.parse(String(posts("/messages")[0][2].body))).toMatchObject({ clientMessageId: id });
});

it("sends the same text to another agent, even when the machine has the earlier message", async () => {
	recovery = "sent";
	await mountWithFailedSend({ id: "landed-3", draftText: "Look at this", text: "Look at this", hasAttachments: false, kind: "send", providerSwitch: { targetHarness: "codex" } });
	let id = "";
	await act(async () => { id = await conversation.send("Look at this", undefined, undefined, undefined, { targetHarness: "claude-code" }); });
	expect(id).not.toBe("landed-3");
	const switched = posts("/provider-switch");
	expect(switched).toHaveLength(1);
	expect(JSON.parse(String(switched[0][2].body))).toMatchObject({ targetHarness: "claude-code" });
});

function RouteHarness({ cfg, id = "qa-session", wait }: { cfg: ServerConfig | null; id?: string; wait: () => Promise<ServerConfig> }) {
	conversation = useMobileConversation(cfg, "qa-host", id, { waitForConnection: wait });
	return null;
}

it("keeps a switch's Ultracode for its retry, even when the draft already named it", async () => {
	await mountWithFailedSend({ id: "switch-1", draftText: "Ultracode: fix it", text: "Ultracode: fix it", hasAttachments: false, kind: "send", providerSwitch: { targetHarness: "claude-code", ultracode: true } });
	await act(async () => { await conversation.retrySend("switch-1"); });
	const switched = posts("/provider-switch");
	expect(switched).toHaveLength(1);
	expect(JSON.parse(String(switched[0][2].body))).not.toHaveProperty("ultracode");
	expect(conversation.completedRetry).toEqual({ id: "switch-1", draftText: "Ultracode: fix it", switchUltracode: true });
});

it.each([false, true])("keeps the retry ID if the chat closes before the composer removes a delivered paste (back before receipt: %s)", async (back) => {
	stored.set(key, JSON.stringify({ id: "pasted", draftText: "Notes", text: "Notes", hasAttachments: true, pastedIds: ["pasted-text-1"] }));
	const screen = (id?: string) => <RouteHarness cfg={config} id={id} wait={async () => config} />;
	await act(async () => { renderer = create(screen()); });
	let answer!: () => void;
	request.mockImplementationOnce(async () => {
		await new Promise<void>((resolve) => { answer = resolve; });
		return { json: async () => ({ outcome: "sent" }) };
	});
	let retry!: Promise<void>;
	await act(async () => { retry = conversation.retrySend("pasted"); });
	if (back) {
		await act(async () => renderer!.update(screen("other-session")));
		await act(async () => renderer!.update(screen()));
	} else await act(async () => renderer!.unmount());
	await act(async () => { answer(); await retry; });
	expect(await readPendingSend(key)).toMatchObject({ id: "pasted", pastedIds: ["pasted-text-1"] });
	expect(posts("/messages")).toEqual([]);
	if (back) expect(conversation.pendingSends).toMatchObject([{ id: "pasted", state: "failed", restored: true }]);
});

it("does not hand a retry's completion to the chat opened while it was delivered", async () => {
	stored.set(key, JSON.stringify({ id: "switch-2", draftText: "Ultracode:\nfix it", typedDraft: "fix it", text: "Ultracode:\nfix it", hasAttachments: false, kind: "send", providerSwitch: { targetHarness: "claude-code", ultracode: true } }));
	const wait = vi.fn(async () => config);
	await act(async () => { renderer = create(<RouteHarness cfg={config} wait={wait} />); });
	let answer!: () => void;
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (init?.method === "POST" && path.endsWith("/provider-switch")) {
			await new Promise<void>((resolve) => { answer = resolve; });
			return { json: async () => ({}) };
		}
		return { json: async () => ({ controller: "ready", capabilities: [], messages: [] }) };
	});
	let retried!: Promise<void>;
	await act(async () => { retried = conversation.retrySend("switch-2"); });
	await act(async () => renderer!.update(<RouteHarness cfg={config} id="other-session" wait={wait} />));
	await act(async () => { answer(); await retried; });
	expect(posts("/provider-switch")).toHaveLength(1);
	expect(conversation.completedRetry).toBeUndefined();
	expect(stored.has(key)).toBe(false);
});

it("does not send again when the chat was left while the resend waited for a route", async () => {
	let release!: (found: ServerConfig) => void;
	const wait = vi.fn(() => new Promise<ServerConfig>((resolve) => { release = resolve; }));
	await act(async () => { renderer = create(<RouteHarness cfg={config} wait={wait} />); });
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (init?.method === "POST" && path.endsWith("/messages")) throw new UnreachableError("offline");
		return { json: async () => ({ controller: "ready", capabilities: ["images"], messages: [] }) };
	});
	vi.useFakeTimers();
	await act(async () => { void conversation.send("Are you there?").catch(() => {}); });
	// The route is gone, so the resend waits for one.
	await act(async () => renderer!.update(<RouteHarness cfg={null} wait={wait} />));
	await act(async () => { await vi.advanceTimersByTimeAsync(LOST_SEND_RESEND_DELAYS_MS[0]); });
	expect(wait).toHaveBeenCalled();
	// Left for another chat, then the route comes back.
	await act(async () => renderer!.update(<RouteHarness cfg={null} id="other-session" wait={wait} />));
	await act(async () => { release(config); await vi.advanceTimersByTimeAsync(30_000); });
	expect(posts("/messages")).toHaveLength(1);
});

it("does not send again when the chat was left and opened again while the resend waited for a route", async () => {
	let release!: (found: ServerConfig) => void;
	const wait = vi.fn(() => new Promise<ServerConfig>((resolve) => { release = resolve; }));
	await act(async () => { renderer = create(<RouteHarness cfg={config} wait={wait} />); });
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (init?.method === "POST" && path.endsWith("/messages")) throw new UnreachableError("offline");
		return { json: async () => ({ controller: "ready", capabilities: ["images"], messages: [] }) };
	});
	vi.useFakeTimers();
	await act(async () => { void conversation.send("Are you there?").catch(() => {}); });
	await act(async () => renderer!.update(<RouteHarness cfg={null} wait={wait} />));
	await act(async () => { await vi.advanceTimersByTimeAsync(LOST_SEND_RESEND_DELAYS_MS[0]); });
	expect(wait).toHaveBeenCalled();
	// Away and back to the same chat, then the route comes back.
	await act(async () => renderer!.update(<RouteHarness cfg={null} id="other-session" wait={wait} />));
	await act(async () => renderer!.update(<RouteHarness cfg={null} wait={wait} />));
	await act(async () => { release(config); await vi.advanceTimersByTimeAsync(30_000); });
	expect(posts("/messages")).toHaveLength(1);
});

it("does not upload or send when the chat was left while the send hashed its files", async () => {
	let finish!: () => void;
	hashing.hold = new Promise<void>((resolve) => { finish = resolve; });
	await act(async () => { renderer = create(<RouteHarness cfg={config} wait={vi.fn()} />); });
	request.mockClear();
	let failed: unknown;
	await act(async () => { void conversation.send("Look at this", images).catch((cause) => { failed = cause; }); });
	// Away and back while the files hash.
	await act(async () => renderer!.update(<RouteHarness cfg={config} id="other-session" wait={vi.fn()} />));
	await act(async () => renderer!.update(<RouteHarness cfg={config} wait={vi.fn()} />));
	await act(async () => { finish(); await Promise.resolve(); });
	expect(failed).toMatchObject({ message: expect.stringContaining("conversation changed") });
	expect(posts("/attachments")).toEqual([]);
	expect(posts("/messages")).toEqual([]);
});

it("does not upload or send when the chat closed while the send hashed its files", async () => {
	let finish!: () => void;
	hashing.hold = new Promise<void>((resolve) => { finish = resolve; });
	await act(async () => { renderer = create(<RouteHarness cfg={config} wait={vi.fn()} />); });
	request.mockClear();
	let failed: unknown;
	await act(async () => { void conversation.send("Look at this", images).catch((cause) => { failed = cause; }); });
	await act(async () => renderer!.unmount());
	renderer = undefined;
	await act(async () => { finish(); await Promise.resolve(); });
	expect(failed).toMatchObject({ message: expect.stringContaining("conversation changed") });
	expect(posts("/attachments")).toEqual([]);
	expect(posts("/messages")).toEqual([]);
});

it("does not send or reserve when the chat was left while the files uploaded", async () => {
	await act(async () => { renderer = create(<RouteHarness cfg={config} wait={vi.fn()} />); });
	request.mockClear();
	const base = request.getMockImplementation()!;
	let finishUpload!: () => void;
	const uploading = new Promise<void>((resolve) => { finishUpload = resolve; });
	request.mockImplementation(async (...args: Parameters<typeof base>) => {
		if (String(args[1]).endsWith("/attachments")) await uploading;
		return base(...args);
	});
	let failed: unknown;
	await act(async () => { void conversation.send("Look at this", images).catch((cause) => { failed = cause; }); });
	expect(posts("/attachments")).toHaveLength(1);
	await act(async () => renderer!.update(<RouteHarness cfg={config} id="other-session" wait={vi.fn()} />));
	await act(async () => renderer!.update(<RouteHarness cfg={config} wait={vi.fn()} />));
	await act(async () => { finishUpload(); });
	expect(failed).toMatchObject({ message: expect.stringContaining("conversation changed") });
	expect(posts("/messages")).toEqual([]);
	expect(stored.has(key)).toBe(false);
	expect(conversation.pendingSends).toEqual([]);
});

it("keeps a send reserved as the chat was left, to retry, instead of sending it", async () => {
	await act(async () => { renderer = create(<RouteHarness cfg={config} wait={vi.fn()} />); });
	request.mockClear();
	let finishWrite!: () => void;
	const writing = new Promise<void>((resolve) => { finishWrite = resolve; });
	storage.setItem.mockImplementationOnce(async (name: string, value: string) => { await writing; stored.set(name, value); });
	let failed: unknown;
	await act(async () => { void conversation.send("Hello").catch((cause) => { failed = cause; }); });
	// Away and back while the record is written: the return reads no record yet.
	await act(async () => renderer!.update(<RouteHarness cfg={config} id="other-session" wait={vi.fn()} />));
	await act(async () => renderer!.update(<RouteHarness cfg={config} wait={vi.fn()} />));
	await act(async () => { finishWrite(); });
	expect(failed).toMatchObject({ message: expect.stringContaining("conversation changed") });
	expect(posts("/messages")).toEqual([]);
	expect(stored.has(key)).toBe(true);
	expect(conversation.pendingSends).toMatchObject([{ draftText: "Hello", state: "failed", restored: true }]);
});

/** Whether the board still hears the machine, for a caller that shows its status. */
let boardHearsMachine = false;
/** The session chat: it shows the machine's status line, so unanswered reads stay quiet. */
function QuietHarness() {
	conversation = useMobileConversation(config, "qa-host", "qa-session", { quietUnanswered: { machineAnswering: boardHearsMachine } });
	return null;
}
/** The reviewer chat: its only outage signal is the error. */
function ReviewerHarness() {
	conversation = useMobileConversation(config, "qa-host", "qa-session", { reviewId: "review-1" });
	return null;
}

/** A shown conversation whose machine then stops answering, or answers each read with `readFailure`. */
async function mountThenLoseMachine(readFailure: Error = new UnreachableError("offline"), Shown: () => null = QuietHarness) {
	boardHearsMachine = false;
	await act(async () => { renderer = create(<Shown />); });
	expect(conversation.snapshot).toBeTruthy();
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (init?.method === "POST" && path.endsWith("/messages")) throw new UnreachableError("offline");
		throw readFailure;
	});
}

it("keeps the conversation quiet when a read fails because the machine did not answer while a dropped send waits to go again", async () => {
	await mountThenLoseMachine();
	vi.useFakeTimers();
	await act(async () => { void conversation.send("Are you there?").catch(() => {}); });
	await act(async () => { await vi.advanceTimersByTimeAsync(LOST_SEND_RESEND_DELAYS_MS[0] / 2); });
	// The turn's events ask for a read inside the outage.
	await act(async () => { await conversation.refresh(); });
	expect(conversation.pendingSends).toMatchObject([{ state: "sending" }]);
	expect(conversation.error).toBeUndefined();
	expect(conversation.snapshot).toBeTruthy();
});

it("keeps a shown conversation quiet when a read fails because the machine did not answer", async () => {
	await mountThenLoseMachine();
	await act(async () => { await conversation.refresh(); });
	expect(conversation.error).toBeUndefined();
	expect(conversation.snapshot).toBeTruthy();
});

// No banner, and no event may follow (an agent's last reply): the quiet read
// must not leave the transcript behind with nothing that reads again.
it("reads a shown conversation again on its own after a quiet failure, until one lands", async () => {
	await mountThenLoseMachine();
	vi.useFakeTimers();
	const reads = () => request.mock.calls.filter((call) => call[2]?.method !== "POST" && /\/conversation(\?|$)/.test(String(call[1]))).length;
	await act(async () => { expect(await conversation.refresh()).toBe(false); });
	const afterFailure = reads();
	request.mockImplementation(async () => ({ json: async () => ({ controller: "ready", capabilities: [], messages: [] }) }));
	await act(async () => { await vi.advanceTimersByTimeAsync(QUIET_READ_RETRY_MS); });
	expect(reads()).toBe(afterFailure + 1);
	await act(async () => { await vi.advanceTimersByTimeAsync(QUIET_READ_RETRY_MS * 3); });
	expect(reads()).toBe(afterFailure + 1);
	await act(async () => { expect(await conversation.refresh()).toBe(true); });
	expect(conversation.error).toBeUndefined();
});

// The reviewer chat has no machine status line: the error is all it shows.
it("does not count a new connection's answer for a read made on the one it replaced", async () => {
	let route = config;
	function Moving() { conversation = useMobileConversation(route, "qa-host", "qa-session"); return null; }
	await act(async () => { renderer = create(<Moving />); });
	const held = Promise.withResolvers<never>();
	request.mockImplementationOnce(() => held.promise);
	const replaced = conversation.refresh();
	route = { ...config };
	await act(async () => { renderer!.update(<Moving />); });
	await act(async () => { held.reject(new UnreachableError("timeout")); expect(await replaced).toBe(false); });
	await act(async () => { expect(await conversation.refresh()).toBe(true); });
});

it("still reports a read the machine did not answer on a screen that does not show the machine's status", async () => {
	await mountThenLoseMachine(new UnreachableError("offline"), ReviewerHarness);
	await act(async () => { await conversation.refresh(); });
	expect(conversation.error).toBeTruthy();
	expect(conversation.snapshot).toBeTruthy();
});

// A page that times out every time (a large one over a slow tunnel) while the
// board polls fine: no status line shows, so the chat must say it is stuck.
it("reports reads that keep going unanswered while the board still hears the machine, and keeps reading", async () => {
	await mountThenLoseMachine();
	boardHearsMachine = true;
	await act(async () => renderer!.update(<QuietHarness />));
	vi.useFakeTimers();
	await act(async () => { await conversation.refresh(); });
	for (let failed = 1; failed < QUIET_READ_FAILURES_BEFORE_ERROR; failed++) {
		expect(conversation.error).toBeUndefined();
		await act(async () => { await vi.advanceTimersByTimeAsync(QUIET_READ_RETRY_MS); });
	}
	expect(conversation.error).toBeTruthy();
	// It still reads by itself, and a read that lands clears the error.
	request.mockImplementation(async () => ({ json: async () => ({ controller: "ready", capabilities: [], messages: [] }) }));
	await act(async () => { await vi.advanceTimersByTimeAsync(QUIET_READ_RETRY_MS); });
	expect(conversation.error).toBeUndefined();
});

// Reads made through an outage the board saw are not this chat's problem: once
// the machine is back, one stray timeout must not raise the error.
it("counts only reads made while the board hears the machine toward reporting the error", async () => {
	await mountThenLoseMachine();
	vi.useFakeTimers();
	await act(async () => { await conversation.refresh(); });
	await act(async () => { await vi.advanceTimersByTimeAsync(QUIET_READ_RETRY_MS * QUIET_READ_FAILURES_BEFORE_ERROR); });
	boardHearsMachine = true;
	await act(async () => renderer!.update(<QuietHarness />));
	await act(async () => { await conversation.refresh(); });
	expect(conversation.error).toBeUndefined();
});

// Once the board loses the machine too, its status line says so: the error the
// chat raised for reads it could not explain is no longer the chat's to show.
it("clears the error it raised for unanswered reads once the board loses the machine too", async () => {
	await mountThenLoseMachine();
	boardHearsMachine = true;
	await act(async () => renderer!.update(<QuietHarness />));
	vi.useFakeTimers();
	await act(async () => { await conversation.refresh(); });
	await act(async () => { await vi.advanceTimersByTimeAsync(QUIET_READ_RETRY_MS * (QUIET_READ_FAILURES_BEFORE_ERROR - 1)); });
	expect(conversation.error).toBeTruthy();
	const readsBefore = request.mock.calls.length;
	boardHearsMachine = false;
	await act(async () => renderer!.update(<QuietHarness />));
	// At the change itself, not at the next read up to QUIET_READ_RETRY_MS later.
	expect(request.mock.calls.length).toBe(readsBefore);
	expect(conversation.error).toBeUndefined();
	expect(conversation.errorUnreachable).toBe(false);
});

// With nothing shown the error drives the full-screen offline states: the
// board losing the machine must not clear it.
it("keeps a first load the machine did not answer marked when the board loses the machine", async () => {
	request.mockImplementation(async () => { throw new UnreachableError("offline"); });
	let answering = true;
	function Fresh() { conversation = useMobileConversation(config, "qa-host", "never-shown-quiet", { quietUnanswered: { machineAnswering: answering } }); return null; }
	await act(async () => { renderer = create(<Fresh />); });
	expect(conversation.errorUnreachable).toBe(true);
	answering = false;
	await act(async () => renderer!.update(<Fresh />));
	expect(conversation.error).toBeTruthy();
	expect(conversation.errorUnreachable).toBe(true);
});

it("stays quiet through any number of unanswered reads while the board has lost the machine too", async () => {
	await mountThenLoseMachine();
	vi.useFakeTimers();
	await act(async () => { await conversation.refresh(); });
	await act(async () => { await vi.advanceTimersByTimeAsync(QUIET_READ_RETRY_MS * (QUIET_READ_FAILURES_BEFORE_ERROR + 2)); });
	expect(conversation.error).toBeUndefined();
});

it("still says so when the machine answered a read with an error", async () => {
	await mountThenLoseMachine(new ApiError(500, "boom", "INTERNAL"));
	await act(async () => { await conversation.refresh(); });
	expect(conversation.error).toBeTruthy();
});

it("still reports a first load the machine did not answer: the offline states and the reconnect retry need it", async () => {
	request.mockImplementation(async () => { throw new UnreachableError("offline"); });
	// A conversation never shown on this phone: nothing cached to show instead.
	function Fresh() { conversation = useMobileConversation(config, "qa-host", "never-shown"); return null; }
	await act(async () => { renderer = create(<Fresh />); });
	expect(conversation.snapshot).toBeUndefined();
	expect(conversation.error).toBeTruthy();
	// The screen says the machine is not answering, not that the chat failed.
	expect(conversation.errorUnreachable).toBe(true);
});

it("marks a first load the machine answered with an error as a load failure", async () => {
	request.mockImplementation(async () => { throw new ApiError(500, "boom", "INTERNAL"); });
	function Fresh() { conversation = useMobileConversation(config, "qa-host", "answered-error"); return null; }
	await act(async () => { renderer = create(<Fresh />); });
	expect(conversation.error).toBeTruthy();
	expect(conversation.errorUnreachable).toBe(false);
});

// The screen reads an unanswered first load again on its own: a chat found
// gone must stop that.
it("stops marking a first load unanswered once the machine says the chat is gone", async () => {
	request.mockImplementation(async () => { throw new UnreachableError("offline"); });
	function Fresh() { conversation = useMobileConversation(config, "qa-host", "gone-later"); return null; }
	await act(async () => { renderer = create(<Fresh />); });
	expect(conversation.errorUnreachable).toBe(true);
	request.mockImplementation(async () => { throw new ApiError(404, "gone", "SESSION_NOT_FOUND"); });
	await act(async () => { await conversation.refresh(); });
	expect(conversation.unavailable).toBeTruthy();
	expect(conversation.errorUnreachable).toBe(false);
});

/**
 * A send whose answer is lost as the machine goes away for `outageMs`: every
 * POST in that time reaches nothing, and with `knownDown` the app has dropped
 * the route, so each reconnect race fails until the machine is back.
 */
async function sendThroughOutage(outageMs: number, knownDown: boolean) {
	const wait = vi.fn(async () => {
		if (Date.now() - startedAt < outageMs) throw new MachineUnreachableError("Studio Mac");
		return config;
	});
	await act(async () => { renderer = create(<RouteHarness cfg={config} wait={wait} />); });
	vi.useFakeTimers();
	const startedAt = Date.now();
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (init?.method === "POST" && path.endsWith("/messages")) {
			if (Date.now() - startedAt < outageMs) throw new UnreachableError("offline");
			return { json: async () => ({ turnId: "qa-turn", duplicate: false }) };
		}
		return { json: async () => ({ controller: "ready", capabilities: ["images"], messages: [] }) };
	});
	const outcome: { id?: string; failed?: unknown } = {};
	await act(async () => { void conversation.send("Are you there?").then((id) => { outcome.id = id; }, (cause) => { outcome.failed = cause; }); });
	if (knownDown) await act(async () => renderer!.update(<RouteHarness cfg={null} wait={wait} />));
	return { outcome, wait };
}

it("keeps sending a lost message through a 30 s outage, under the same id", async () => {
	const { outcome } = await sendThroughOutage(30_000, false);
	await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
	expect(outcome.failed).toBeUndefined();
	const ids = posts("/messages").map((call) => JSON.parse(String(call[2].body)).clientMessageId);
	expect(new Set(ids)).toEqual(new Set([outcome.id]));
	expect(conversation.pendingSends).toEqual([]);
});

it("keeps waiting while the machine is known down instead of failing on the first reconnect that finds nothing", async () => {
	const { outcome, wait } = await sendThroughOutage(30_000, true);
	await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
	expect(wait).toHaveBeenCalled();
	expect(outcome.failed).toBeUndefined();
	expect(conversation.pendingSends).toMatchObject([{ state: "sending" }]);
	await act(async () => { await vi.advanceTimersByTimeAsync(33_000); });
	expect(outcome.failed).toBeUndefined();
	expect(conversation.pendingSends).toEqual([]);
	expect(new Set(posts("/messages").map((call) => JSON.parse(String(call[2].body)).clientMessageId))).toEqual(new Set([outcome.id]));
});

it("says the connection dropped once a known-down machine stays away past the window", async () => {
	const { outcome } = await sendThroughOutage(Infinity, true);
	await act(async () => { await vi.advanceTimersByTimeAsync(LOST_SEND_RESEND_WINDOW_MS - 5_000); });
	expect(outcome.failed).toBeUndefined();
	await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
	expect(outcome.failed).toMatchObject({ deliveryUncertain: true });
	expect(conversation.pendingSends).toMatchObject([{ state: "failed", error: SEND_CONNECTION_LOST_COPY }]);
});

it("does not send late when the wait for a route ends past the window", async () => {
	const backAt = LOST_SEND_RESEND_WINDOW_MS + 15_000;
	// The route wait started inside the window answers only once the machine is back.
	const wait = vi.fn(() => new Promise<ServerConfig>((resolve) => { setTimeout(() => resolve(config), Math.max(0, startedAt + backAt - Date.now())); }));
	await act(async () => { renderer = create(<RouteHarness cfg={config} wait={wait} />); });
	vi.useFakeTimers();
	const startedAt = Date.now();
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (init?.method === "POST" && path.endsWith("/messages")) {
			if (Date.now() - startedAt < backAt) throw new UnreachableError("offline");
			return { json: async () => ({ turnId: "qa-turn", duplicate: false }) };
		}
		return { json: async () => ({ controller: "ready", capabilities: ["images"], messages: [] }) };
	});
	let failed: unknown;
	await act(async () => { void conversation.send("Are you there?").catch((cause) => { failed = cause; }); });
	await act(async () => renderer!.update(<RouteHarness cfg={null} wait={wait} />));
	const triedInWindow = posts("/messages").length;
	await act(async () => { await vi.advanceTimersByTimeAsync(backAt + 5_000); });
	expect(posts("/messages")).toHaveLength(triedInWindow);
	expect(failed).toMatchObject({ deliveryUncertain: true });
	expect(conversation.pendingSends).toMatchObject([{ state: "failed", error: SEND_CONNECTION_LOST_COPY }]);
});

it("still fails at once when the reconnect finds an incompatible machine", async () => {
	const wait = vi.fn(async (): Promise<ServerConfig> => { throw Object.assign(new Error("Update Orchestrator on this machine."), { code: "HOST_INCOMPATIBLE" }); });
	await act(async () => { renderer = create(<RouteHarness cfg={config} wait={wait} />); });
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (init?.method === "POST" && path.endsWith("/messages")) throw new UnreachableError("offline");
		return { json: async () => ({ controller: "ready", capabilities: ["images"], messages: [] }) };
	});
	vi.useFakeTimers();
	let failed: unknown;
	await act(async () => { void conversation.send("Are you there?").catch((cause) => { failed = cause; }); });
	await act(async () => renderer!.update(<RouteHarness cfg={null} wait={wait} />));
	await act(async () => { await vi.advanceTimersByTimeAsync(LOST_SEND_RESEND_DELAYS_MS[0] + 100); });
	expect(failed).toMatchObject({ deliveryUncertain: true });
	expect(wait).toHaveBeenCalledTimes(1);
});

it("continues a stopped turn under one id until the chat no longer offers it, and never from a chat already left", async () => {
	let offered: string | undefined = "t1";
	request.mockImplementation(async (_cfg, _path: string, init?: RequestInit) => ({ json: async () => init?.method === "POST" ? { turnId: "t2", duplicate: false } : { controller: "ready", capabilities: [], messages: [], continueTurnId: offered } }));
	await act(async () => { renderer = create(<Harness />); });
	const ids = () => posts("/messages").map((call) => JSON.parse(String(call[2].body)).clientMessageId);
	await act(async () => { await conversation.continueTurn("t1"); });
	await act(async () => { await conversation.continueTurn("t1"); });
	expect(new Set(ids()).size).toBe(1);
	offered = undefined;
	await act(async () => { await conversation.refresh(); });
	offered = "t1";
	await act(async () => { await conversation.refresh(); });
	await act(async () => { await conversation.continueTurn("t1"); });
	expect(new Set(ids()).size).toBe(2);

	let back!: (cfg: ServerConfig) => void;
	await act(async () => renderer!.update(<RouteHarness cfg={null} wait={() => new Promise((resolve) => { back = resolve; })} />));
	let refused: unknown;
	await act(async () => { void conversation.continueTurn("t1").catch((cause) => { refused = cause; }); });
	const sent = posts("/messages").length;
	await act(async () => renderer!.unmount());
	renderer = undefined;
	await act(async () => { back(config); });
	expect(posts("/messages")).toHaveLength(sent);
	expect(refused).toBeInstanceOf(Error);
});

/** Photo uploads that never finish, ending only when the app aborts them, as on a stalled uplink. */
function stallUploads(suffix: string) {
	const answer = request.getMockImplementation()!;
	request.mockImplementation((cfg, path: string, init?: RequestInit) => init?.method === "POST" && path.endsWith(suffix)
		? new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Request cancelled"), { name: "AbortError" }))))
		: answer(cfg, path, init));
}

it.each(["/attachments", "/messages"])("lets a reviewer photo reply stalled in its %s upload be cancelled", async (suffix) => {
	stallUploads(suffix);
	await act(async () => { renderer = create(<ReviewerHarness />); });
	const outcome = vi.fn();
	await act(async () => { void conversation.send("Look at this", images).catch(outcome); });
	expect(posts(suffix)).toHaveLength(1);
	expect(outcome).not.toHaveBeenCalled();
	await act(async () => { conversation.cancelReviewerSend(); });
	expect(outcome).toHaveBeenCalledOnce();
	expect(posts(suffix)[0][2].signal.aborted).toBe(true);
	// Nothing went to the reviewer from the first upload; the second may have, so it keeps Retry and Discard.
	expect(conversation.pendingSends).toMatchObject(suffix === "/messages" ? [{ state: "failed" }] : []);
});

it("cancels a reviewer photo reply that is waiting for the machine's connection", async () => {
	let connected: (route: ServerConfig) => void = () => {};
	const wait = () => new Promise<ServerConfig>((resolve) => { connected = resolve; });
	function ReconnectingReviewer({ cfg }: { cfg: ServerConfig | null }) {
		conversation = useMobileConversation(cfg, "qa-host", "qa-session", { reviewId: "review-1", waitForConnection: wait });
		return null;
	}
	await act(async () => { renderer = create(<ReconnectingReviewer cfg={config} />); });
	await act(async () => renderer!.update(<ReconnectingReviewer cfg={null} />));
	const outcome = vi.fn();
	await act(async () => { void conversation.send("Look at this", images).catch(outcome); });
	expect(conversation.pendingSends).toMatchObject([{ state: "waiting" }]);
	await act(async () => { conversation.cancelReviewerSend(); });
	expect(outcome).toHaveBeenCalledOnce();
	expect(conversation.pendingSends).toEqual([]);
	await act(async () => { connected(config); });
	expect(posts("/attachments")).toHaveLength(0);
});

it("cancels a reviewer photo reply between its automatic retries", async () => {
	await mountThenLoseMachine(new UnreachableError("offline"), ReviewerHarness);
	const lost = request.getMockImplementation()!;
	request.mockImplementation(async (cfg, path: string, init?: RequestInit) => path.endsWith("/attachments") ? { json: async () => ({ paths: [".ao/a.png"] }) } : lost(cfg, path, init));
	vi.useFakeTimers();
	const outcome = vi.fn();
	await act(async () => { void conversation.send("Look at this", images).catch(outcome); });
	await act(async () => { await vi.advanceTimersByTimeAsync(LOST_SEND_RESEND_DELAYS_MS[0] / 2); });
	expect(posts("/messages")).toHaveLength(1);
	await act(async () => { conversation.cancelReviewerSend(); });
	expect(outcome).toHaveBeenCalledOnce();
	expect(conversation.pendingSends).toMatchObject([{ state: "failed" }]);
	await act(async () => { await vi.advanceTimersByTimeAsync(LOST_SEND_RESEND_DELAYS_MS[1]); });
	expect(posts("/messages")).toHaveLength(1);
});

it.each([false, true])("stops the stalled upload when the reopened reviewer chat discards the reply (another reply refused first: %s)", async (another) => {
	stallUploads("/messages");
	await act(async () => { renderer = create(<ReviewerHarness />); });
	await act(async () => { void conversation.send("Look at this", images).catch(() => {}); });
	await act(async () => renderer!.unmount());
	await act(async () => { renderer = create(<ReviewerHarness />); });
	expect(conversation.pendingSends).toMatchObject([{ state: "failed", restored: true }]);
	if (another) await act(async () => { await expect(conversation.send("Another reply", images)).rejects.toThrow("Resolve the previous message"); });
	expect(posts("/messages")).toHaveLength(1);
	expect(posts("/messages")[0][2].signal.aborted).toBe(false);
	await act(async () => { await conversation.discardSend(conversation.pendingSends[0].id); });
	expect(posts("/messages")[0][2].signal.aborted).toBe(true);
	expect(conversation.pendingSends).toEqual([]);
});

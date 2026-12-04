import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";
import { UnreachableError } from "../connectionError";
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
vi.mock("../config", () => ({ machineIdentity: () => "qa-host", authHeaders: () => ({}), httpBase: () => "http://qa-host" }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));
vi.mock("./conversationEvents", () => ({ subscribeConversationEvents: () => () => {} }));
vi.mock("./conversationPoll", () => ({ conversationPollIntervalFor: () => null }));
vi.mock("./savedConversations", () => ({ conversationSaver: { schedule: () => {}, flush: async () => {} }, loadSavedConversation: async () => null }));
import { SEND_CONNECTION_LOST_COPY, useMobileConversation, type MobileConversation } from "./useConversation";
import { pendingSendKey } from "./pendingSend";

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
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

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
	await mountWithFailedSend({ id: "landed-1", draftText: "Look at this", text: stagedText, hasAttachments: true, attachmentsStaged: true, kind: "send" });
	let id = "";
	await act(async () => { id = await conversation.send("Look at this", images); });
	expect(id).toBe("landed-1");
	expect(posts("/attachments")).toEqual([]);
	expect(posts("/messages")).toEqual([]);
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
	await act(async () => { await expect(conversation.send("Look at this", images)).rejects.toMatchObject({ deliveryUncertain: true }); });
	expect(JSON.parse(stored.get(key)!)).toMatchObject({ hasAttachments: true, attachmentsStaged: true });
	expect(conversation.pendingSends).toMatchObject([{ state: "failed", error: SEND_CONNECTION_LOST_COPY }]);
});

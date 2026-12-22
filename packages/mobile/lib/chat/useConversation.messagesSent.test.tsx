import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";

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
vi.mock("expo-crypto", async () => { const { createHash } = await import("node:crypto"); return { CryptoDigestAlgorithm: { SHA256: "SHA-256" }, digestStringAsync: async (_algorithm: string, data: string) => createHash("sha256").update(data).digest("hex") }; });
vi.mock("../config", () => ({ machineIdentity: () => "qa-host", authHeaders: () => ({}), httpBase: () => "http://qa-host" }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));
vi.mock("./conversationEvents", () => ({ subscribeConversationEvents: () => () => {} }));
vi.mock("./conversationPoll", () => ({ conversationPollIntervalFor: () => null }));
vi.mock("./savedConversations", () => ({ conversationSaver: { schedule: () => {}, flush: async () => {} }, loadSavedConversation: async () => null }));
import { MOBILE_EVENTS } from "../telemetry/events";
import { setMessageSentSink } from "../telemetry/messagesSent";
import { sanitizeMobileProperties } from "../telemetry/sanitize";
import { pendingSendKey } from "./pendingSend";
import { useMobileConversation, type MobileConversation } from "./useConversation";

const config = {} as ServerConfig;
const key = pendingSendKey("qa-host", "qa-session");
const sink = vi.fn();
let renderer: ReactTestRenderer | undefined;
let conversation: MobileConversation;
/** The request path the machine refuses a POST to, if any. */
let refused: string | null;
function Harness({ reviewId }: { reviewId?: string }) { conversation = useMobileConversation(config, "qa-host", "qa-session", reviewId ? { reviewId } : undefined); return null; }

const counted = () => sink.mock.calls.map(([event, properties]) => ({ event, ...properties }));
const sent = (outcome: "succeeded" | "failed") => ({ event: MOBILE_EVENTS.messageSent, mode: "chat", outcome });

async function mount(reviewId?: string) {
	await act(async () => { renderer = create(<Harness reviewId={reviewId} />); });
	sink.mockClear();
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	stored.clear(); vi.clearAllMocks(); refused = null;
	setMessageSentSink(sink);
	request.mockImplementation(async (_cfg, path: string, init?: RequestInit) => {
		if (init?.method === "POST" && refused && path.endsWith(refused)) throw new ApiError(500, "refused", "INTERNAL");
		return { json: async () => init?.method === "POST" ? { turnId: "qa-turn", duplicate: false } : { controller: "ready", capabilities: [], messages: [] } };
	});
});
afterEach(async () => {
	setMessageSentSink(null);
	if (renderer) await act(async () => renderer!.unmount());
	renderer = undefined;
	vi.unstubAllGlobals();
});

it("counts a delivered message once, with the composer and outcome only", async () => {
	await mount();
	await act(async () => { await conversation.send("Ship the fix"); });
	expect(counted()).toEqual([sent("succeeded")]);
	expect(JSON.stringify(sink.mock.calls)).not.toContain("Ship the fix");
	// Everything it sends is in the event's allowlist.
	expect(sanitizeMobileProperties(MOBILE_EVENTS.messageSent, sink.mock.calls[0][1])).toEqual(sink.mock.calls[0][1]);
});

it("counts a message the machine refused as failed", async () => {
	await mount();
	refused = "/messages";
	await act(async () => { await expect(conversation.send("Ship the fix")).rejects.toThrow(); });
	expect(counted()).toEqual([sent("failed")]);
});

it("counts a steer into a running turn", async () => {
	await mount();
	await act(async () => { await conversation.steer("Use the other file"); });
	expect(counted()).toEqual([sent("succeeded")]);
});

it("counts a Retry of a failed message, and nothing for a Retry with nothing left to send", async () => {
	stored.set(key, JSON.stringify({ id: "lost-1", draftText: "Ship the fix", text: "Ship the fix", hasAttachments: false, kind: "send" }));
	await mount();
	expect(conversation.pendingSends).toMatchObject([{ id: "lost-1", state: "failed" }]);
	await act(async () => { await conversation.retrySend("lost-1"); });
	await act(async () => { await conversation.retrySend("gone"); });
	expect(counted()).toEqual([sent("succeeded")]);
});

it("counts an edited message, delivered or refused", async () => {
	await mount();
	await act(async () => { await conversation.editMessage("qa-turn", "Ship the fix now", "edit-1"); });
	refused = "/edit";
	await act(async () => { await expect(conversation.editMessage("qa-turn", "Ship it", "edit-2")).rejects.toThrow(); });
	expect(counted()).toEqual([sent("succeeded"), sent("failed")]);
});

it("does not count a message to a reviewer, or its Retry", async () => {
	stored.set(pendingSendKey("qa-host", "review:qa-review"), JSON.stringify({ id: "lost-1", draftText: "Look again", text: "Look again", hasAttachments: false, kind: "send" }));
	await mount("qa-review");
	const posts = () => request.mock.calls.filter(([, , init]) => init?.method === "POST").length;
	expect(conversation.pendingSends).toMatchObject([{ id: "lost-1", state: "failed" }]);
	await act(async () => { await conversation.retrySend("lost-1"); });
	expect(posts()).toBe(1);
	await act(async () => { await conversation.acknowledgeSend("lost-1"); });
	await act(async () => { await conversation.send("Look at the tests too"); });
	expect(posts()).toBe(2);
	expect(counted()).toEqual([]);
});

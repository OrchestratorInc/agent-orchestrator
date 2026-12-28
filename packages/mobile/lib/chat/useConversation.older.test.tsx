import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";

const fixture = vi.hoisted(() => ({ request: vi.fn(), stored: new Map<string, string>() }));
vi.mock("../api", () => ({ apiRequest: fixture.request, ApiError: class extends Error {}, ATTACHMENT_REQUEST_TIMEOUT_MS: 1 }));
vi.mock("../config", () => ({ machineIdentity: (cfg: { hostId?: string }) => `host.${cfg.hostId}`, authHeaders: () => ({}), httpBase: () => "http://qa-host", DEFAULT_CONFIG: {}, hostMachineIdentity: (id: string) => `host.${id}` }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => fixture.stored.get(key) ?? null,
	setItem: async (key: string, value: string) => { fixture.stored.set(key, value); },
	removeItem: async (key: string) => { fixture.stored.delete(key); },
	getAllKeys: async () => [...fixture.stored.keys()],
	multiRemove: async (keys: string[]) => { for (const key of keys) fixture.stored.delete(key); },
} }));
vi.mock("expo-file-system", () => import("./savedConversations.fakes").then((fakes) => fakes.fileSystemModule));
vi.mock("expo-crypto", () => import("./savedConversations.fakes").then((fakes) => fakes.cryptoModule));
vi.mock("expo-secure-store", () => import("./savedConversations.fakes").then((fakes) => fakes.secureStoreModule));
vi.mock("./conversationEvents", () => ({ subscribeConversationEvents: () => () => {} }));
vi.mock("./conversationPoll", () => ({ conversationPollIntervalFor: () => null }));
import { resetSavedChatFakes } from "./savedConversations.fakes";
import { resetSavedChatMachines } from "./savedChatMachines";
import { useMobileConversation, type MobileConversation } from "./useConversation";

const lan = { hostId: "a", host: "192.168.1.20" } as ServerConfig;
let renderer: ReactTestRenderer | undefined;
let conversation!: MobileConversation;
function Harness({ sessionId = "older-chat" }: { sessionId?: string }) {
	conversation = useMobileConversation(lan, "host.a", sessionId);
	return null;
}

const page = (oldest: number, hasMoreBefore: boolean) => ({
	json: async () => ({
		controller: "ready", capabilities: [], conversationId: "c-older", latestSequence: 80, oldestSequence: oldest, hasMoreBefore,
		messages: [{ id: `m${oldest}`, sequence: oldest, role: "user", text: "hello" }],
	}),
});
const failed = Object.assign(new Error("500 Internal Server Error"), { status: 500, detail: "pq: relation does not exist", requestId: "req-42" });
let olderFails = true;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.stored.clear();
	resetSavedChatFakes();
	resetSavedChatMachines();
	olderFails = true;
	fixture.request.mockReset().mockImplementation(async (_cfg: ServerConfig, path: string) => {
		if (!path.includes("beforeSequence")) return page(51, true);
		if (olderFails) throw failed;
		return page(1, false);
	});
});
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

it("keeps the request reference of a failed older page until a retry reads it", async () => {
	await act(async () => { renderer = create(<Harness />); });
	expect(conversation.snapshot).toMatchObject({ oldestSequence: 51, hasMoreBefore: true });

	await act(async () => { await conversation.loadOlder(); });
	expect(conversation.olderError).toContain("Reference: req-42");
	expect(conversation.olderError).not.toContain("pq:");
	expect(conversation.actionError).toBeUndefined();

	olderFails = false;
	await act(async () => { await conversation.loadOlder(); });
	expect(conversation.olderError).toBeUndefined();
	expect(conversation.snapshot).toMatchObject({ oldestSequence: 1, hasMoreBefore: false });
});

it("does not carry a failed older page over to another chat at the same cursor", async () => {
	await act(async () => { renderer = create(<Harness />); });
	await act(async () => { await conversation.loadOlder(); });
	expect(conversation.olderError).toBeDefined();

	await act(async () => renderer!.update(<Harness sessionId="other-chat" />));
	expect(conversation.snapshot).toMatchObject({ oldestSequence: 51, hasMoreBefore: true });
	expect(conversation.olderError).toBeUndefined();
});

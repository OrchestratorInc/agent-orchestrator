import { beforeEach, describe, expect, it, vi } from "vitest";

const pages = vi.hoisted(() => ({ calls: [] as string[], pending: new Map<string, () => void>() }));
vi.mock("./api", () => ({
	getConversationPage: vi.fn(async (_cfg: unknown, sessionId: string) => {
		pages.calls.push(sessionId);
		if (sessionId === "terminal") throw new Error("no conversation");
		return page(sessionId);
	}),
}));

import type { ServerConfig } from "../config";
import { loadAgentPreviews, previewItems, primeAgentChat, turnMarks } from "./agentPreviews";
import { conversationPageCache, conversationPageCacheKey } from "./conversationPageCache";
import { formatReplyTime } from "./replyTime";
import type { ConversationActivity, ConversationItem, ConversationMessage, ConversationSnapshot, ConversationTurn } from "./types";

const message = (id: string, role: "user" | "assistant", text: string, turnId = "t1"): ConversationMessage => ({ kind: "message", id, turnId, sequence: 1, revision: 1, role, origin: "human", text, streaming: false, createdAt: "2026-12-03T20:41:00Z" });
const activity = (id: string, status: ConversationActivity["status"], summary: string): ConversationActivity => ({ kind: "activity", id, turnId: "t2", sequence: 2, revision: 1, activityKind: "command", status, summary, createdAt: "2026-12-03T20:42:00Z" });
const turn = (id: string, state: ConversationTurn["state"], seconds?: number): ConversationTurn => ({ id, state, requestedAt: "2026-12-03T20:41:00Z", startedAt: "2026-12-03T20:41:00Z", completedAt: seconds === undefined ? undefined : new Date(Date.parse("2026-12-03T20:41:00Z") + seconds * 1000).toISOString() });
function page(sessionId: string): ConversationSnapshot {
	return { sessionId, items: [message(`${sessionId}-p`, "user", "Plan it"), message(`${sessionId}-r`, "assistant", "Done")], turns: [turn("t1", "completed", 4)] } as unknown as ConversationSnapshot;
}
const cfg = { url: "http://lab" } as unknown as ServerConfig;

describe("previewItems", () => {
	// A card shows what the chat shows: messages with words in them, and a turn's live step while it runs.
	it("keeps the messages with text, and a running turn's latest step after them", () => {
		const items: ConversationItem[] = [message("a", "user", "Plan it"), activity("x", "completed", "Read files"), message("b", "assistant", "  "), message("c", "assistant", "Here is the plan"), activity("y", "running", "Running tests")];
		expect(previewItems(items).map((item) => item.id)).toEqual(["a", "c", "y"]);
	});

	it("leaves a settled step out", () => {
		expect(previewItems([message("a", "user", "Hi"), activity("x", "completed", "Read files")]).map((item) => item.id)).toEqual(["a"]);
	});
});

describe("turnMarks", () => {
	// The rows ChatTimeline draws around a settled turn, so a card lines up with its chat.
	it("puts the turn's status under its prompt and the time under its last reply", () => {
		const items = [message("p", "user", "Plan it"), message("r1", "assistant", "First"), message("r2", "assistant", "Last")];
		const marks = turnMarks(items, [turn("t1", "completed", 4)]);
		expect(marks.p).toEqual({ status: "Worked for 4s" });
		expect(marks.r2).toEqual({ time: formatReplyTime("2026-12-03T20:41:00Z") });
		expect(marks.r1).toBeUndefined();
	});

	it("words a failed or stopped turn as the chat does, and marks nothing while one runs", () => {
		expect(turnMarks([message("p", "user", "Go")], [turn("t1", "failed", 75)]).p).toEqual({ status: "Failed after 1m 15s" });
		expect(turnMarks([message("p", "user", "Go")], [turn("t1", "interrupted")]).p).toEqual({ status: "Turn stopped" });
		expect(turnMarks([message("p", "user", "Go")], [turn("t1", "running")])).toEqual({});
	});
});

describe("loadAgentPreviews", () => {
	beforeEach(() => { pages.calls.length = 0; });

	it("reads each agent once, and not again moments later", async () => {
		await loadAgentPreviews(cfg, "lab", ["a1", "a2", "a3"]);
		expect([...pages.calls].sort()).toEqual(["a1", "a2", "a3"]);
		await loadAgentPreviews(cfg, "lab", ["a1", "a2", "a3"]);
		expect(pages.calls).toHaveLength(3);
	});

	it("reads nothing without a connection", async () => {
		await loadAgentPreviews(null, "lab", ["b1"]);
		expect(pages.calls).toEqual([]);
	});

	// The chosen agent's chat opens on the lines its card showed, not a loader.
	it("seeds the chosen agent's chat with its card's page, leaving a chat that holds pages alone", async () => {
		await loadAgentPreviews(cfg, "lab", ["c1", "c2"]);
		primeAgentChat("lab", "c1");
		expect(conversationPageCache.get(conversationPageCacheKey("lab", "c1"))?.[0]?.items.map((item) => item.id)).toEqual(["c1-p", "c1-r"]);
		const held = { ...page("c2"), items: [] } as unknown as ConversationSnapshot;
		conversationPageCache.set(conversationPageCacheKey("lab", "c2"), [held]);
		primeAgentChat("lab", "c2");
		expect(conversationPageCache.get(conversationPageCacheKey("lab", "c2"))?.[0]).toBe(held);
	});

	// Kept for the app's life, but not without end: the longest unread cards go first.
	it("lets the oldest cards go past its cap, reading them again when asked", async () => {
		const many = Array.from({ length: 60 }, (_, at) => `m${at}`);
		await loadAgentPreviews(cfg, "cap", many);
		pages.calls.length = 0;
		await loadAgentPreviews(cfg, "cap", ["m0", "m59"]);
		expect(pages.calls).toEqual(["m0"]);
	});

	it("survives an agent with no conversation", async () => {
		await expect(loadAgentPreviews(cfg, "lab", ["terminal"])).resolves.toBeUndefined();
	});
});

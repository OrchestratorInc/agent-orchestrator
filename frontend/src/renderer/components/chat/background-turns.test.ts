import { describe, expect, it } from "vitest";
import type { ConversationActivity, ConversationMessage, ConversationTurn } from "../../types/conversation";
import { daemonTurnIds, opensWithDigestMarker, shownWakeItems } from "./background-turns";

const lead = (turnId: string, extra: Partial<ConversationMessage> = {}): ConversationMessage => ({
	kind: "message", id: `${turnId}-lead`, turnId, sequence: 1, revision: 0, role: "user", origin: "automation",
	streaming: false, createdAt: "2026-12-20T00:00:00Z", text: "Check in on the workers.", ...extra,
});

describe("daemonTurnIds", () => {
	it("counts a turn the app opened, but not a new orchestrator's kickoff, whose replies are its hello", () => {
		const turns = daemonTurnIds({ items: [lead("wake"), lead("hello", { clientMessageId: "orchestrator-greeting:qa-engineer-2" })], turns: [] });
		expect(turns.has("wake")).toBe(true);
		expect(turns.has("hello")).toBe(false);
	});

	it("shows a subagent result's final answer once, and keeps a silent, narrated, digest-marked or running one hidden", () => {
		const results = (turnId: string) => lead(turnId, { text: "Reports since your previous turn:\n\n[done] [Research](ao://sessions/p/s-1)\n\nThe user doesn't see this message or your subagents. If other parts of this work are still running, end with no text." });
		const step = (turnId: string, sequence: number): ConversationActivity => ({ kind: "activity", id: `${turnId}-step`, turnId, sequence, revision: 0, activityKind: "mcp_tool", status: "completed", summary: "ao: session_read", createdAt: "2026-12-20T00:00:01Z" });
		const said = (id: string, turnId: string, text: string, sequence = 3): ConversationMessage => ({ ...lead(turnId), id, sequence, role: "assistant", origin: "provider", text });
		const answer = said("answer", "answered", "Usage is up and frames got smoother.");
		const items = [
			results("answered"), step("answered", 2), answer,
			results("silent"), said("blank", "silent", " "),
			results("narrated"), said("narration", "narrated", "Let me read the report.", 2), step("narrated", 3),
			results("digest"), said("marked", "digest", "[digest] Filed."),
			results("running"), said("streaming", "running", "Usage is up"),
			lead("wake"), said("wake-reply", "wake", "Merged."),
			lead("tracked", { text: "Why you woke: Research finished.\nWake key: wk_1\n\nThe user doesn't see this message or your subagents." }), step("tracked", 2), said("after-tool", "tracked", "Told you above."),
		];
		const turns: ConversationTurn[] = [...["answered", "silent", "narrated", "digest", "wake", "tracked"].map((id) => ({ id, state: "completed" as const, requestedAt: "" })), { id: "running", state: "running", requestedAt: "" }];
		const daemon = daemonTurnIds({ items, turns });
		expect([...daemon].sort()).toEqual(["digest", "narrated", "running", "silent", "tracked", "wake"]);
		const answered = [step("answered", 2), answer];
		expect(shownWakeItems(answered, { state: "completed" }, daemon)).toBe(answered);
		expect(shownWakeItems(items.slice(5, 8), { state: "completed" }, daemon)).toEqual([]);
	});
});

describe("replies marked for the digest", () => {
	const reply = (id: string, text: string, streaming = false): ConversationMessage => ({
		kind: "message", id, turnId: "review", sequence: 2, revision: 0, role: "assistant", origin: "provider", streaming, createdAt: "2026-12-20T00:00:01Z", text,
	});

	it("reads the marker at the start, in any case and inside Markdown, and a streaming start that may become it", () => {
		for (const text of ["[digest] Passed.", "  [Digest]", "**[digest]** Passed.", "> [DIGEST] Passed.", "\n- `[digest]` Passed."]) expect(opensWithDigestMarker(text)).toBe(true);
		for (const text of ["See [digest] below.", "Digest: passed.", "[PR #12](https://github.com/o/r/pull/12) passed.", ""]) expect(opensWithDigestMarker(text)).toBe(false);
		expect(opensWithDigestMarker("[dig", true)).toBe(true);
		expect(opensWithDigestMarker("[dig")).toBe(false);
		expect(opensWithDigestMarker("[PR", true)).toBe(false);
		expect(opensWithDigestMarker("", true)).toBe(false);
	});

	it("never shows one, even in a turn the chat otherwise shows whole", () => {
		const items = [
			lead("review", { text: "AO review done: approved\nPR: https://github.com/o/r/pull/12688\nReviewed commit: 6e51cc1\nRun: run-1" }),
			reply("r1", "[digest] #12688 (density and collapse) passed review."),
			reply("r2", "[digest]"),
			reply("r3", "#12688 is ready to merge."),
		];
		const daemon = daemonTurnIds({ items, turns: [] });
		expect(daemon.has("review")).toBe(false);
		expect(shownWakeItems(items, undefined, daemon).map((item) => item.id)).toEqual(["review-lead", "r3"]);
		const plain = [items[0]!, items[3]!];
		expect(shownWakeItems(plain, undefined, daemon)).toBe(plain);
	});
});

describe("a wake the user's message joined", () => {
	const say = (id: string, sequence: number, text: string): ConversationMessage => ({
		kind: "message", id, turnId: "wake", sequence, revision: 0, role: "assistant", origin: "provider", streaming: false, createdAt: "2026-12-20T00:00:01Z", text,
	});
	const steer: ConversationActivity = {
		kind: "activity", id: "ask", turnId: "wake", sequence: 3, revision: 0, activityKind: "system", status: "completed",
		summary: "Status?", createdAt: "2026-12-20T00:00:02Z", detail: { event: "steer", origin: "human", text: "Status?" },
	};
	const shown = (items: Parameters<typeof shownWakeItems>[0], state?: string) =>
		shownWakeItems(items, state ? { state } : undefined, new Set(["wake"])).map((item) => item.id);

	it("shows what it says from that message on, and falls back to its last words when nothing followed", () => {
		const before = [lead("wake"), say("private", 2, "Noted the merge."), steer];
		expect(shown([...before, say("answer", 4, "All green.")])).toEqual(["wake-lead", "ask", "answer"]);
		expect(shown(before)).toEqual(["wake-lead", "ask"]);
		expect(shown(before, "completed")).toEqual(["wake-lead", "private", "ask"]);
		expect(shown([...before, say("held", 4, "[digest] Merged.")], "completed")).toEqual(["wake-lead", "ask"]);
	});

	it("keeps the wake hidden when an agent's message joined it", () => {
		const agent = { ...steer, detail: { ...steer.detail, senderSessionId: "proj-7" } };
		expect(shown([lead("wake"), agent, say("answer", 4, "Noted.")], "completed")).toEqual([]);
	});
});

describe("what follows finish_wake", () => {
	const say = (id: string, sequence: number, text: string): ConversationMessage => ({
		kind: "message", id, turnId: "wake", sequence, revision: 0, role: "assistant", origin: "provider", streaming: false, createdAt: "2026-12-20T00:00:01Z", text,
	});
	const act = (id: string, sequence: number, extra: Partial<ConversationActivity>): ConversationActivity => ({
		kind: "activity", id, turnId: "wake", sequence, revision: 0, activityKind: "system", status: "completed", summary: "", createdAt: "2026-12-20T00:00:01Z", ...extra,
	});
	const card = act("card", 2, { activityKind: "user_input", summary: "Merge now?" });
	const finish = act("finish", 3, { activityKind: "mcp_tool", summary: "ao: finish_wake" });
	const told = act("told", 5, { summary: "The build broke.", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "The build broke." } } });
	const shown = (items: Parameters<typeof shownWakeItems>[0]) =>
		shownWakeItems(items, { state: "completed" }, new Set(["wake"])).map((item) => item.id);

	it("stays hidden, so a question shows only in its card", () => {
		expect(shown([lead("wake"), card, finish, say("again", 4, "Should I merge now?")])).toEqual(["wake-lead", "card", "finish"]);
	});

	it("never takes the message finish_wake sent with it", () => {
		expect(shown([lead("wake"), card, finish, say("again", 4, "The build broke."), told])).toEqual(["wake-lead", "card", "finish", "told"]);
	});

	it("shows when the call failed, or when the user's message joined the wake", () => {
		const text = say("again", 4, "Should I merge now?");
		expect(shown([lead("wake"), card, { ...finish, status: "failed" }, text])).toContain("again");
		const steer = act("steer", 2.5, { summary: "Status?", detail: { event: "steer", origin: "human", text: "Status?" } });
		expect(shown([lead("wake"), card, steer, finish, text])).toContain("again");
	});
});

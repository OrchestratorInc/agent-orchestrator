import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "../../types/conversation";
import { daemonTurnIds, opensWithDigestMarker, shownWakeItems } from "./background-turns";
import { isOrchestratorGreetingNote } from "./orchestratorGreeting";

const lead = (turnId: string, extra: Partial<ConversationMessage> = {}): ConversationMessage => ({
	kind: "message", id: `${turnId}-lead`, turnId, sequence: 1, revision: 0, role: "user", origin: "automation",
	streaming: false, createdAt: "2026-12-20T00:00:00Z", text: "Check in on the workers.", ...extra,
});

describe("daemonTurnIds", () => {
	it("counts a turn the app opened, but not a new orchestrator's kickoff, whose replies are its hello", () => {
		const turns = daemonTurnIds([lead("wake"), lead("hello", { clientMessageId: "orchestrator-greeting:qa-engineer-2" })]);
		expect(turns.has("wake")).toBe(true);
		expect(turns.has("hello")).toBe(false);
	});

	it("knows the kickoff by its text once it moved here with its orchestrator, and never takes the user's words for it", () => {
		const text = "The user just made you in Orchestrator and opened your chat. This note is hidden from them: they see only what you write next, as your first messages.";
		expect(daemonTurnIds([lead("hello", { text })]).has("hello")).toBe(false);
		expect(isOrchestratorGreetingNote(lead("hello", { text }))).toBe(true);
		expect(isOrchestratorGreetingNote(lead("quoted", { origin: "human", text }))).toBe(false);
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

	it("shows how a wake ended when it came here with its orchestrator, but not a digest or a worker's move", () => {
		const wake = lead("review", { text: "Why you woke: api is blocked.\n\nWhat's new:\n\napi: which database?" });
		const shown = (items: ConversationMessage[], state: string) => shownWakeItems(items, { state }, daemonTurnIds(items)).map((item) => item.id);
		const items = [wake, reply("r1", "Looking."), reply("r2", "api needs a database name.")];
		expect(shown(items, "recovered")).toEqual(["r2"]);
		expect(shown(items, "completed")).toEqual([]);
		expect(shown([wake, reply("r1", "Looking."), reply("r2", "[digest] Nothing new.")], "recovered")).toEqual([]);
		const moved = lead("review", { text: "Worker checkout-2 moved to the cloud as session 9a4f8e1d and continues there. Do not respawn it." });
		expect(shown([moved, reply("r1", "Understood.")], "recovered")).toEqual([]);
	});

	it("never shows one, even in a turn the chat otherwise shows whole", () => {
		const items = [
			lead("review", { text: "AO review done: approved\nPR: https://github.com/o/r/pull/12688\nReviewed commit: 6e51cc1\nRun: run-1" }),
			reply("r1", "[digest] #12688 (density and collapse) passed review."),
			reply("r2", "[digest]"),
			reply("r3", "#12688 is ready to merge."),
		];
		const daemon = daemonTurnIds(items);
		expect(daemon.has("review")).toBe(false);
		expect(shownWakeItems(items, undefined, daemon).map((item) => item.id)).toEqual(["review-lead", "r3"]);
		const plain = [items[0]!, items[3]!];
		expect(shownWakeItems(plain, undefined, daemon)).toBe(plain);
	});
});

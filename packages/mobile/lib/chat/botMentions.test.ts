// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ambiguousMention, mentionedBots, replacedBotNotices, tooOldToMention, type BotReply } from "./botMentions";
import { findComposerSuggestion, replaceComposerSuggestion } from "./composerSuggestions";
import { rankMentions } from "./mentionMenu";
import { sharedFrom } from "./automationMessages";
import { readableConversationItems } from "./timelineModel";
import type { ConversationItem, ConversationSnapshot } from "./types";

const bots = [{ projectId: "p-qa", name: "QA", look: "blue" }, { projectId: "p-qa2", name: "QA Two", look: "red" }, { projectId: "p-bo", name: "Bo", look: "green" }];
const named = (text: string) => mentionedBots(text, bots).map((mention) => mention.name);

describe("who a message mentions", () => {
	it("reads whole names after an @, in order and once each", () => {
		expect(named("@bo and @QA Two: compare notes, @Bo.")).toEqual(["Bo", "QA Two"]);
		expect(named("(@QA), is @QA Two free?")).toEqual(["QA", "QA Two"]);
	});

	it("takes no address, path or longer word for a name", () => {
		expect(named("mail me@bo.dev, see @bo/index.ts, @bo.ts, @Bob and @QAs")).toEqual([]);
		expect(mentionedBots("@Bo", undefined)).toEqual([]);
	});

	it("takes no linked session's title for a mention", () => {
		expect(named("see [@Bo](ao://sessions/p/w-1) and [fix \\[@QA\\]](ao://sessions/p/w-2)")).toEqual([]);
		expect(named("see [@Bo](ao://sessions/p/w-1), @QA")).toEqual(["QA"]);
		expect(named("[@Bo] please look")).toEqual(["Bo"]);
	});

	it("tells apart orchestrators that share a name only by the one picked", () => {
		const novas = [{ projectId: "a1-x", name: "Nova (a1)", look: "", sharedName: "Nova" }, { projectId: "b2-x", name: "Nova (b2)", look: "", sharedName: "nova" }, ...bots];
		expect(mentionedBots("@Nova (b2) then @Nova (a1), @Bo", novas).map((mention) => mention.projectId)).toEqual(["b2-x", "a1-x", "p-bo"]);
		expect(["@Nova (b2) and @Bo", "ask Nova", "@Novak"].map((text) => ambiguousMention(text, novas))).toEqual([undefined, undefined, undefined]);
		expect(ambiguousMention("@Nova (b2), and @nova?", novas)?.toLowerCase()).toBe("nova");
		expect(ambiguousMention("@Bo", bots)).toBeUndefined();
	});

	it("never takes one picked earlier, and gone since, for the one left with its name", () => {
		const left = [{ projectId: "77d0e4aa-2", name: "Nova", look: "" }];
		expect(ambiguousMention("@Nova (3f2a91bc) ship it", left)).toBe("Nova (3f2a91bc)");
		expect(ambiguousMention("@Nova ship it (3f2a91bc)", left)).toBeUndefined();
		expect(ambiguousMention("@Nova (77d0e4aa) ship it", left)).toBeUndefined();
		expect(mentionedBots("@Nova (77d0e4aa) ship it", left)).toEqual([{ projectId: "77d0e4aa-2", name: "Nova" }]);
		// "İ" grows when lowercased.
		expect(ambiguousMention("İİ @Nova (3f2a91bc) ship it", left)).toBe("Nova (3f2a91bc)");
		expect(ambiguousMention("@İpek (3f2a91bc) ship it", [{ projectId: "77d0e4aa-2", name: "İpek", look: "" }])).toBe("İpek (3f2a91bc)");
	});

	it("knows the machines that would silently ignore a mention", () => {
		const old = ["0.16.2", "0.9.12", "0.16.3-nightly.202612230110", "0.16.3-nightly.202612230110+9f0c1ab"];
		const able = ["0.16.3", "0.16.3-nightly.202612231938", "0.17.0-nightly.202701010000", "0.16.10", "1.0.0", "dev", undefined];
		expect([...old, ...able].filter(tooOldToMention)).toEqual(old);
	});

	it("still mentions the one picked from the list", () => {
		const trigger = findComposerSuggestion("ask @tw")!;
		expect(rankMentions({ bots, files: undefined, query: trigger.query })).toEqual([{ value: "QA Two", label: "QA Two", bot: { look: "red" } }]);
		expect(named(replaceComposerSuggestion("ask @tw", trigger, "@QA Two", true))).toEqual(["QA Two"]);
	});
});

const notice = (sequence: number, status: BotReply["status"], turnId = "t-1") => ({
	kind: "activity", id: `n-${sequence}`, sequence, turnId, activityKind: "system", status: "completed", summary: "", createdAt: "2026-12-24T10:00:00Z",
	detail: { event: "bot_reply", botReply: { name: "Bo", projectId: "p-bo", sessionId: "s-bo", status, text: "Done", mention: "m-1" } },
}) as unknown as ConversationItem;

describe("a mentioned orchestrator's notices", () => {
	it("shows only the newest, and an answer over anything that lands after it", () => {
		expect([...replacedBotNotices([notice(1, "working"), notice(2, "needs_input")])]).toEqual(["n-1"]);
		expect([...replacedBotNotices([notice(1, "working"), notice(2, "answered"), notice(3, "working")])]).toEqual(["n-1", "n-3"]);
	});

	it("shows an answer to a message still waiting in the queue", () => {
		const snapshot = { items: [notice(1, "working", "t-q"), notice(2, "answered", "t-q")], turns: [{ id: "t-q", state: "queued" }] } as unknown as ConversationSnapshot;
		expect(readableConversationItems(snapshot, undefined, true).map((item) => item.id)).toEqual(["n-2"]);
	});
});

it("reads a message shared from another orchestrator's chat as the user's own", () => {
	const message = { kind: "message", id: "m", sequence: 1, role: "user", origin: "automation", authoredByUser: true, senderDisplayName: "QA", text: "[via QA] @Bo run the tests" } as unknown as ConversationItem;
	expect(sharedFrom(message)).toEqual({ name: "QA", body: "@Bo run the tests" });
	expect(sharedFrom({ ...message, authoredByUser: false } as ConversationItem)).toBeNull();
});

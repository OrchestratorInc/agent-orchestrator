import { describe, expect, it } from "vitest";
import { orchestratorItems, userTurnIds, wakeTurnIds } from "./orchestratorReplies";
import type { ConversationItem } from "./types";

const message = (id: string, turnId: string, role: "user" | "assistant", text: string, origin: "human" | "automation" | "provider"): ConversationItem =>
	({ kind: "message", id, turnId, sequence: 1, revision: 0, role, origin, text, streaming: false, createdAt: "2026-12-22T00:00:00Z" });

describe("orchestratorItems", () => {
	it("keeps a streaming reply mounted and counts a relayed prompt as the user's", () => {
		const streaming = { ...message("a", "t1", "assistant", "[d", "provider"), streaming: true } as ConversationItem;
		expect(orchestratorItems([streaming], new Set())).toEqual([streaming]);
		expect([...userTurnIds([message("v", "t2", "user", "[via Grok] Status?", "automation")])]).toEqual(["t2"]);
	});

	it("leaves summary-only replies out of AO's turns and keeps the user's words", () => {
		const items = [
			message("ci", "t1", "user", "CI passed on o/r#28", "automation"),
			message("a", "t1", "assistant", "[digest] Nothing else to do.", "provider"),
			message("b", "t2", "assistant", "[digest] Should I merge it?", "provider"),
			message("ask", "t3", "user", "Status?", "human"),
			message("c", "t3", "assistant", "[digest] All green.", "provider"),
		];
		const shown = orchestratorItems(items, userTurnIds(items));
		expect(shown.map((item) => item.kind === "message" && item.text)).toEqual(["CI passed on o/r#28", "Should I merge it?", "Status?", "All green."]);
	});
});

const activity = (id: string, turnId: string, detail: object): ConversationItem =>
	({ kind: "activity", id, turnId, sequence: 2, revision: 0, activityKind: "system", status: "completed", summary: "", detail, createdAt: "2026-12-22T00:00:00Z" }) as ConversationItem;

const woke = (text: string) => message("lead", "t", "user", text, "automation");

const sources: [string, ConversationItem[]][] = [
	["a worker report", [woke("Why you woke: B reported done.")]],
	["a follow-up", [woke("Why you woke: your follow-up fu_1 is due.")]],
	["a routine", [woke("Why you woke: the morning brief routine.")]],
	["a silent worker", [woke("Why you woke: C has been silent for an hour.")]],
	["a steered report", [woke("Why you woke: B needs input."), activity("steer", "t", { event: "steer", text: "Why you woke: C is stuck.", origin: "automation", senderLabel: "Worker · C" })]],
	["a partly loaded turn", []],
	["pull request feedback", [{ ...woke("CI passed on o/r#28"), senderLabel: "GitHub" } as ConversationItem]],
];

const cases = sources.flatMap(([source, lead]) => (["off", "on"] as const).flatMap((toggle) => (["marked", "unmarked", "question"] as const).map((said) => ({ source, lead, toggle, said }))));

describe("what a V2 orchestrator chat shows", () => {
	it.each(cases)("after $source, toggle $toggle, $said", ({ source, lead, toggle, said }) => {
		const line = said === "question" ? "Should I merge #28?" : "#28 is green.";
		const card = said === "marked" ? (toggle === "on" ? "digest" : undefined) : source === "pull request feedback" ? undefined : "tell";
		const items = [
			...lead,
			message("reply", "t", "assistant", `${said === "unmarked" ? "" : "[digest] "}${line}`, "provider"),
			...(card ? [activity("card", "t", { event: "orchestrator_message", orchestratorMessage: card === "digest" ? { kind: card, text: "While you were away", items: [line] } : { kind: card, text: line } })] : []),
		];
		const hidden = wakeTurnIds({ items, turns: [{ id: "t", state: "completed", requestedAt: "2026-12-22T00:00:00Z" }], hasMoreBefore: source === "a partly loaded turn" });
		const replies = orchestratorItems(items, userTurnIds(items), hidden).flatMap((item) => (item.kind === "message" && item.role === "assistant" ? [item.text] : []));
		expect(replies).toEqual(said === "marked" && toggle === "off" ? [] : [line]);
	});
});

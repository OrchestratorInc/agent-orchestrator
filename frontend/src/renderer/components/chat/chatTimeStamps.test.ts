// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ConversationItem } from "../../types/conversation";
import { timeStampedMessageIds } from "./chatTimeStamps";

const at = (minute: number) => new Date(2026, 0, 1, 10, minute).toISOString();
const message = (id: string, role: "user" | "assistant", minute: number, text = "hi") =>
	({ kind: "message", id, role, origin: role === "user" ? "human" : "provider", text, createdAt: at(minute) }) as ConversationItem;
const tell = (id: string, minute: number) =>
	({ kind: "activity", id, activityKind: "system", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "PR is up" } }, createdAt: at(minute) }) as ConversationItem;

describe("timeStampedMessageIds", () => {
	it("stamps the first message and any from either side after a quiet spell of 15 minutes", () => {
		const items = [message("a", "user", 0), message("b", "assistant", 1), message("c", "user", 10), message("d", "assistant", 40), tell("e", 50), tell("f", 70)];
		expect([...timeStampedMessageIds(items)]).toEqual(["a", "d", "f"]);
	});

	it("stamps the first message of a new day however close it is", () => {
		const late = { ...message("a", "assistant", 0), createdAt: new Date(2026, 0, 1, 23, 58).toISOString() } as ConversationItem;
		const early = { ...message("b", "assistant", 0), createdAt: new Date(2026, 0, 2, 0, 3).toISOString() } as ConversationItem;
		expect([...timeStampedMessageIds([late, early])]).toEqual(["a", "b"]);
	});

	it("skips what draws no bubble, so the next message keeps its stamp", () => {
		expect([...timeStampedMessageIds([message("a", "assistant", 0, " "), tell("b", 1)])]).toEqual(["b"]);
	});

	it("leaves out an automation prompt, so the reply that answers it hours later opens the new group", () => {
		const automation = { ...message("b", "user", 60), origin: "automation" } as ConversationItem;
		expect([...timeStampedMessageIds([message("a", "assistant", 0), automation, message("c", "assistant", 61)])]).toEqual(["a", "c"]);
	});

	it("counts a time already shown above the chat, such as an orchestrator's greeting", () => {
		const greeted = at(0);
		expect(timeStampedMessageIds([message("a", "user", 1)], greeted).size).toBe(0);
		expect([...timeStampedMessageIds([message("a", "user", 20)], greeted)]).toEqual(["a"]);
	});
});

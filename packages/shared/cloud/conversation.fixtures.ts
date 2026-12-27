import type { CloudClientEvent } from "./conversation-types";

const events = (frames: Array<[string, Record<string, unknown>]>): CloudClientEvent[] =>
	frames.map(([type, payload], index) => ({
		sessionId: "shared-chat",
		sequence: index + 1,
		type,
		payload,
		createdAt: new Date(Date.UTC(2026, 11, 28, 0, 0, index)).toISOString(),
	}));
const start: Array<[string, Record<string, unknown>]> = [
	["chat.user_message", { turnId: "turn", text: "Check this" }],
	["chat.turn_started", { turnId: "turn", attempt: 1 }],
];

export const cloudConversationReplayCases = [
	{
		name: "whitespace in streamed prose and code",
		events: events([
			...start,
			["chat.user_message", { turnId: "turn", text: " \n" }],
			["chat.turn_steered", { turnId: "turn", text: " \n" }],
			...["Hello", " ", "world", "\n", "```ts\nconst", " ", "answer = 42;", "\n", "```"].map(
				(text) => ["chat.assistant_delta", { turnId: "turn", itemId: "reply", text }] as [string, Record<string, unknown>],
			),
			["chat.turn_completed", { turnId: "turn" }],
		]),
		texts: ["Hello world\n```ts\nconst answer = 42;\n```"],
		itemCount: 2,
	},
	{
		name: "whole subagent reply",
		events: events([
			...start,
			[
				"chat.activity",
				{
					turnId: "turn",
					activity: { id: "child", kind: "mcp_tool", status: "completed", summary: "Helper", detail: { text: "The helper finished", parentProviderItemId: "spawn" } },
				},
			],
			["chat.turn_completed", { turnId: "turn" }],
		]),
		texts: [],
		activity: { status: "completed", text: "The helper finished" },
	},
	{
		name: "replies belong to their steer and attempt",
		events: events([
			...start,
			["chat.assistant_delta", { turnId: "turn", itemId: "reply", text: "Before", attempt: 1 }],
			["chat.turn_steered", { turnId: "turn", text: "Use the other file" }],
			["chat.assistant_delta", { turnId: "turn", itemId: "reply", text: "After", attempt: 1 }],
			["chat.turn_aborted", { turnId: "turn", error: "Connection lost" }],
			["chat.turn_started", { turnId: "turn", attempt: 2 }],
			["chat.assistant_delta", { turnId: "turn", itemId: "reply", text: "Retried", attempt: 2 }],
			["chat.turn_completed", { turnId: "turn" }],
		]),
		texts: ["Before", "After", "Retried"],
	},
	...(["chat.turn_completed", "chat.turn_aborted", "chat.turn_interrupted"] as const).map((type) => ({
		name: `unfinished command after ${type}`,
		events: events([
			...start,
			["chat.activity", { turnId: "turn", activity: { id: "command", kind: "command", status: "running", summary: "Command", detail: { command: "sleep 1" } } }],
			[type, { turnId: "turn" }],
		]),
		texts: [],
		activity: { status: type === "chat.turn_interrupted" ? "cancelled" : "recovered" },
	})),
];

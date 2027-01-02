import { act, createElement } from "react";
import TestRenderer from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationItem } from "../chat/types";
import type { HostedProjectRow } from "../hostedRows";
import { unreadReplies } from "./unreadReplies";

const tail = vi.hoisted(() => vi.fn());
const cloud = vi.hoisted(() => ({ status: "ready", org: { id: "org" }, sessions: [{ id: "s1", projectId: "p" }], client: { listChatEvents: vi.fn() } }));
const app = vi.hoisted(() => ({ configForHost: (hostId: string) => ({ hostId }) }));
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("../chat/api", () => ({ getConversationTail: tail }));
vi.mock("../cloud/CloudProvider", () => ({ useCloud: () => cloud }));
vi.mock("../store", () => ({ useApp: () => app }));

import { forgetLatestMessages, useLatestMessages, type LatestMessages } from "./useLatestMessages";

const said = (sequence: number, role: "user" | "assistant", text: string, extra: Record<string, unknown> = {}) =>
	({ kind: "message", id: `m${sequence}`, sequence, revision: 1, turnId: "t", role, origin: role === "user" ? "human" : "provider", text, streaming: false, createdAt: `2026-12-23T10:00:0${sequence}Z`, ...extra }) as ConversationItem;
const page = (items: ConversationItem[], hasMoreBefore = false) => ({ items, turns: [], controller: { state: "ready" }, oldestSequence: items[0]?.sequence ?? 1, hasMoreBefore });
const row = (link: Record<string, unknown>, hostId = "mac") => ({ project: { id: "p", hostId }, link: { id: "s1", mode: "chat", status: "idle", activityAt: "1", ...link } }) as unknown as HostedProjectRow;

let shown: LatestMessages;
let tree: TestRenderer.ReactTestRenderer | undefined;
const Probe = ({ rows }: { rows: HostedProjectRow[] }) => { shown = useLatestMessages(rows); return null; };
const show = (...rows: HostedProjectRow[]) => act(async () => { const next = createElement(Probe, { rows }); tree ? tree.update(next) : (tree = TestRenderer.create(next)); });
const texts = () => [...shown.values()].map((message) => message?.text ?? null);

describe("each orchestrator's newest message", () => {
	beforeEach(() => { act(() => tree?.unmount()); tree = undefined; forgetLatestMessages(); tail.mockReset(); cloud.client.listChatEvents.mockReset(); });

	it("is the person's until the reply comes, and is read again only when the orchestrator moves", async () => {
		tail.mockResolvedValueOnce(page([said(1, "assistant", "Done."), said(2, "user", "Where are we?")]));
		await show(row({ status: "working" }));
		expect(texts()).toEqual(["Where are we?"]);
		await show(row({ status: "working" }));
		expect(tail).toHaveBeenCalledTimes(1);
		tail.mockResolvedValueOnce(page([said(2, "user", "Where are we?"), said(3, "assistant", "Two left.")]));
		await show(row({ status: "idle", activityAt: "2" }));
		expect(texts()).toEqual(["Two left."]);
	});

	it("is the question it waits on, until that is answered", async () => {
		const asked = (status: string) => ({ kind: "activity", id: "q", sequence: 2, revision: 1, turnId: "t", activityKind: "user_input", status, summary: "Agent question", createdAt: "2026-12-23T10:00:02Z", detail: { inputMode: "form", message: "Pick one", schema: { type: "object", properties: { question_0: { type: "string", description: "What should I do first?", enum: ["Hunt for bugs"] } } } } }) as unknown as ConversationItem;
		tail.mockResolvedValueOnce(page([said(1, "user", "Hi"), asked("pending")]));
		await show(row({ status: "needs_input" }));
		expect(texts()).toEqual(["What should I do first?"]);
		tail.mockResolvedValueOnce(page([said(1, "user", "Hi"), asked("resolved"), said(3, "assistant", "Started the hunt.")]));
		await show(row({ status: "needs_input", updatedAt: "2" }));
		expect(texts()).toEqual(["Started the hunt."]);
	});

	it("is what the person steered in, not what another agent did", async () => {
		const steer = (sequence: number, detail: Record<string, unknown>) => ({ kind: "activity", id: `s${sequence}`, sequence, revision: 1, turnId: "t", activityKind: "system", status: "completed", summary: "Steered", createdAt: `2026-12-23T10:00:0${sequence}Z`, detail: { event: "steer", ...detail } }) as unknown as ConversationItem;
		tail.mockResolvedValueOnce(page([said(1, "assistant", "On it."), steer(2, { origin: "human", text: "Skip the docs" }), steer(3, { senderSessionId: "w1", text: "Tests pass" })]));
		await show(row({ status: "working" }));
		expect(texts()).toEqual(["Skip the docs"]);
	});

	it("looks further back past wakes its chat hides, and tries a failed read again", async () => {
		tail.mockRejectedValueOnce(new Error("offline"));
		await show(row({}));
		expect(texts()).toEqual([]);
		tail.mockResolvedValueOnce(page([said(8, "user", "Why you woke", { origin: "daemon", turnId: "w" }), said(9, "assistant", "Nothing to say.", { turnId: "w" })], true));
		tail.mockResolvedValueOnce(page([said(1, "user", "Ship it"), said(2, "assistant", "Shipped.")]));
		await show(row({}));
		expect(tail.mock.calls.at(-1)?.[3]).toBe(8);
		expect(texts()).toEqual(["Shipped."]);
	});

	it("does not restore an old preview after the same session has been forgotten and read again", async () => {
		let finish!: (value: unknown) => void;
		tail.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
			.mockResolvedValueOnce(page([said(1, "assistant", "Current")]));
		await show(row({}));
		act(() => forgetLatestMessages());
		await show(row({}));
		await act(async () => { finish(page([said(1, "assistant", "Old")])); });
		expect(texts()).toEqual(["Current"]);
	});

	it("reads further back while every reply it has is unread, so the count is whole", async () => {
		tail.mockResolvedValueOnce(page([said(5, "assistant", "Four."), said(6, "assistant", "Five.")], true));
		tail.mockResolvedValueOnce(page([said(1, "assistant", "Read."), said(2, "user", "Go on"), said(3, "assistant", "Two."), said(4, "assistant", "Three.")]));
		const moved = row({ unread: true, readAt: "2026-12-23T10:00:02Z" });
		await show(moved);
		expect(unreadReplies(moved, [...shown.values()][0], undefined)).toEqual({ count: 4, more: false });
	});

	it("reads a Cloud chat's newest events, and nothing from a control plane that cannot read back", async () => {
		cloud.client.listChatEvents.mockResolvedValueOnce({ events: [] });
		await show(row({}, "orchestrator-cloud"));
		expect(texts()).toEqual([]);
		cloud.client.listChatEvents.mockResolvedValueOnce({ hasOlder: false, events: [
			{ sequence: 1, type: "chat.user_message", createdAt: "2026-12-23T10:00:00Z", payload: { turnId: "t", text: "Hello" } },
			{ sequence: 2, type: "chat.assistant_delta", createdAt: "2026-12-23T10:00:01Z", payload: { turnId: "t", itemId: "i", text: "Hi " } },
			{ sequence: 3, type: "chat.assistant_delta", createdAt: "2026-12-23T10:00:02Z", payload: { turnId: "t", itemId: "i", text: "there." } },
		] });
		await show(row({ activityAt: "2" }, "orchestrator-cloud"));
		expect(texts()).toEqual(["Hi there."]);
	});
});
